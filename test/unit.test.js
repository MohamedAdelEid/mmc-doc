const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { createEncryption } = require('../src/crypto');
const { hashPassword, verifyPassword } = require('../src/passwords');
const { createRealtime } = require('../src/realtime');
const { sequence } = require('../src/validation');
const { encryptFile, decryptFile, frameSize } = require('../src/file-format');

const keys = Object.fromEntries(['first', 'second'].map(id => [id, randomBytes(32).toString('base64')]));
const encryptionFor = (active, keyring = keys) => createEncryption({ MMC_ENCRYPTION_KEYS: JSON.stringify(keyring), MMC_ACTIVE_KEY: active });

test('authenticated envelopes preserve bytes, reject substitution, and read old key versions', () => {
  const first = encryptionFor('first');
  const next = encryptionFor('second');
  const original = randomBytes(128);
  const ciphertext = first.seal(original, 'attachment:object:bytes');
  assert.notDeepEqual(ciphertext, original);
  assert.notDeepEqual(first.seal(original, 'attachment:object:bytes'), ciphertext);
  assert.deepEqual(next.open(ciphertext, 'attachment:object:bytes'), original);
  assert.throws(() => next.open(ciphertext, 'attachment:unrelated:bytes'));
  assert.throws(() => encryptionFor('second', { second: keys.second }).open(ciphertext, 'attachment:object:bytes'), /Unknown/);
  ciphertext[ciphertext.length - 1] ^= 1;
  assert.throws(() => next.open(ciphertext, 'attachment:object:bytes'));
});

test('streaming objects preserve original bytes and reject reordered, corrupted, truncated and substituted streams', async t => {
  const directory = await fs.mkdtemp(path.join(tmpdir(), 'mmc-stream-'));
  const original = path.join(directory, 'original.mmc');
  const altered = path.join(directory, 'altered.mmc');
  t.after(async () => {
    await fs.rm(original, { force: true });
    await fs.rm(altered, { force: true });
    await fs.rmdir(directory);
  });
  const bytes = randomBytes(frameSize * 3 + 19);
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const context = 'attachment:synthetic:bytes';
  const first = encryptionFor('first');
  const next = encryptionFor('second');
  async function collect(file, binding = context, sha = checksum) {
    const chunks = [];
    for await (const part of decryptFile(file, bytes.length, sha, next, binding)) chunks.push(part);
    return Buffer.concat(chunks);
  }
  const segments = [bytes.subarray(0, 7), bytes.subarray(7, 46379), bytes.subarray(46379)];
  assert.equal(await encryptFile(original, segments, bytes.length, first, context, checksum), checksum);
  assert.deepEqual(await collect(original), bytes);
  assert.notEqual((await fs.readFile(original)).includes(bytes.subarray(0, 32)), true);
  await assert.rejects(collect(original, 'attachment:other:bytes'));
  await assert.rejects(collect(original, context, '0'.repeat(64)));
  const stored = await fs.readFile(original);
  const start = 'MMC2:first:'.length + 24;
  const frame = frameSize + 17;
  const reordered = Buffer.concat([stored.subarray(0, start), stored.subarray(start + frame, start + frame * 2),
    stored.subarray(start, start + frame), stored.subarray(start + frame * 2)]);
  const corrupted = Buffer.from(stored);
  corrupted[corrupted.length - 1] ^= 1;
  for (const changed of [reordered, corrupted, stored.subarray(0, -1)]) {
    await fs.writeFile(altered, changed);
    await assert.rejects(collect(altered));
  }
});

test('scrypt uses independent salts and handles unknown accounts', async () => {
  const password = 'a synthetic password for tests';
  const one = await hashPassword(password);
  const two = await hashPassword(password);
  assert.notEqual(one, two);
  assert.equal(await verifyPassword(password, one), true);
  assert.equal(await verifyPassword(password + 'x', one), false);
  assert.equal(await verifyPassword(password, null), false);
});

test('unsigned cursor validation preserves 64-bit precision', () => {
  assert.equal(sequence('18446744073709551615'), '18446744073709551615');
  assert.equal(sequence('00020'), '20');
  for (const invalid of ['-1', 'x', '18446744073709551616', '1.2', 9, ['1']]) assert.throws(() => sequence(invalid));
});

test('production origin is HTTPS and storage cannot be in the public directory', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', APP_ORIGIN: 'http://localhost:3847' }), /HTTPS/);
  assert.throws(() => loadConfig({ APP_ORIGIN: 'https://example.test/doc' }), /origin/);
  assert.throws(() => loadConfig({ MMC_STORAGE_PATH: './public/uploads' }), /outside public/);
});

test('Pusher authorizes only the session channel and publishes public configuration without its secret', () => {
  const realtime = createRealtime({ pusher: { key: 'testkey', secret: 'testsecret', cluster: 'eu', appId: '1', useTLS: true } });
  const session = { id: 'session-id' };
  assert.deepEqual(realtime.clientConfig(session), { key: 'testkey', cluster: 'eu', channel: 'private-mmc-session-id' });
  assert.match(realtime.authorize(session, { socket_id: '123.456', channel_name: 'private-mmc-session-id' }).auth, /^testkey:[a-f0-9]{64}$/);
  for (const params of [{ socket_id: '123.456', channel_name: 'private-mmc-other' }, { socket_id: 'x', channel_name: 'private-mmc-session-id' }]) {
    assert.throws(() => realtime.authorize(session, params), { status: 403 });
  }
});

test('the public documentation and messaging shell are served independently of MySQL', async t => {
  process.env.MMC_ENCRYPTION_KEYS = JSON.stringify(keys);
  process.env.MMC_ACTIVE_KEY = 'first';
  const { app } = require('../server').createApp(loadConfig({}));
  const server = await new Promise(resolve => {
    const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
  });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const docs = await fetch(origin);
  assert.equal(docs.status, 200);
  const html = await docs.text();
  assert.match(html, /<h1 id="brand-title">MMC Doc<\/h1>/);
  assert.match(html, /Draft docs only/);
  assert.doesNotMatch(html, /login-form|send-form/);
  assert.match(await (await fetch(origin + '/messages')).text(), /id="login-form"/);
  assert.equal((await fetch(origin + '/assets/vendor/pusher.js')).status, 200);
  assert.equal((await fetch(origin + '/api/messages')).status, 404);
  assert.equal((await fetch(origin + '/api/messaging/conversation/messages')).status, 401);
});
