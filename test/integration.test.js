const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID, createHash, createHmac } = require('node:crypto');
const { spawn } = require('node:child_process');
const { mkdtemp } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');

function script(file, args = [], input = '') {
  return new Promise((resolve, reject) => {
    const runner = spawn(process.execPath, [file, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    runner.stdout.on('data', data => { output += data; });
    runner.stderr.on('data', data => { output += data; });
    runner.on('error', reject);
    runner.on('close', code => code ? reject(new Error(output)) : resolve(output));
    runner.stdin.end(input);
  });
}

test('real MySQL API and independent writer contract', { skip: process.env.MMC_TEST_MYSQL !== '1', timeout: 90000 }, async t => {
  assert.match(process.env.DB_NAME || '', /^mmc_test_[a-z0-9_]+$/, 'Use a dedicated empty test database');
  assert.equal(process.env.DB_HOST, '127.0.0.1');
  const key = randomBytes(32).toString('base64');
  process.env.MMC_ENCRYPTION_KEYS = JSON.stringify({ test: key });
  process.env.MMC_ACTIVE_KEY = 'test';
  process.env.MMC_EXTERNAL_LOOKUP_KEY = randomBytes(32).toString('base64');
  const { pool, transaction } = require('../src/db');
  const { createEncryption } = require('../src/crypto');
  const { createApp } = require('../server');
  const { loadConfig } = require('../src/config');
  const encryption = createEncryption();
  t.after(() => pool.end());
  const [[empty]] = await pool.query("SELECT COUNT(*) AS tables FROM information_schema.tables WHERE table_schema = DATABASE()");
  assert.equal(String(empty.tables), '0', 'The test database must be empty');

  await pool.query('CREATE TABLE rooms (id INT PRIMARY KEY)');
  await pool.query('CREATE TABLE messages (id INT PRIMARY KEY)');
  await pool.query('INSERT INTO rooms VALUES (7)');
  await pool.query('INSERT INTO messages VALUES (9)');
  await script('scripts/migrate.js');
  await script('scripts/migrate.js');
  assert.equal((await pool.query('SELECT id FROM rooms'))[0][0].id, 7);
  assert.equal((await pool.query('SELECT id FROM messages'))[0][0].id, 9);
  const password = 'synthetic test account password';
  await script('scripts/provision.js', ['test-user'], password);
  const fixtureIdentity = randomUUID();
  const [[fixtureUser]] = await pool.query("SELECT id FROM messaging_users WHERE kind = 'external'");
  const identityDigest = createHmac('sha256', Buffer.from(process.env.MMC_EXTERNAL_LOOKUP_KEY, 'base64'))
    .update(JSON.stringify(['identity', 'test-provider', 'stable-external-id'])).digest();
  await pool.execute(`INSERT INTO messaging_external_identities (id, user_id, provider, identity_digest, identity_content)
    VALUES (?, ?, ?, ?, ?)`, [fixtureIdentity, fixtureUser.id, 'test-provider', identityDigest,
    encryption.sealJson({ identity: 'stable-external-id' }, `identity:${fixtureIdentity}`)]);
  const [[identity]] = await pool.query('SELECT * FROM messaging_external_identities');
  assert.equal(encryption.openJson(identity.identity_content, `identity:${identity.id}`).identity, 'stable-external-id');
  const storage = await mkdtemp(path.join(tmpdir(), 'mmc-files-'));
  const config = loadConfig({
    APP_ORIGIN: 'http://localhost:3847', MMC_STORAGE_PATH: storage, MMC_INTEGRATION_ENABLED: 'true',
    PUSHER_APP_ID: '1', PUSHER_KEY: 'testkey', PUSHER_SECRET: 'testsecret', PUSHER_CLUSTER: 'eu',
  });
  const { app } = createApp(config);
  const server = await new Promise(resolve => {
    const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
  });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  config.origin = origin;
  let cookie;
  let csrf;
  async function request(resource, options = {}) {
    const { method = 'GET', body, headers, anonymous = false } = options;
    const list = { Origin: config.origin, ...headers };
    if (!anonymous && cookie) {
      list.Cookie = cookie;
      if (csrf && list['X-CSRF-Token'] === undefined) list['X-CSRF-Token'] = csrf;
    }
    if (body && !list['Content-Type']) list['Content-Type'] = 'application/json';
    const response = await fetch(origin + '/api/messaging' + resource, {
      method, headers: list, body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    return { response, status: response.status, data: response.headers.get('content-type')?.includes('json') ? await response.json() : null };
  }
  assert.equal((await request('/conversation/messages')).status, 401);
  assert.equal((await request('/session', { method: 'POST', body: { username: "x' OR 1=1", password } })).status, 401);
  assert.equal((await request('/session', { method: 'POST', body: { username: 'test-user', password: 'wrong' } })).status, 401);
  const login = await request('/session', { method: 'POST', body: { username: 'test-user', password } });
  assert.equal(login.status, 200);
  const setCookie = login.response.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  cookie = setCookie.split(';')[0];
  csrf = login.data.csrf_token;
  const create = body => request('/conversation/messages', { method: 'POST', body });
  const clientId = randomUUID();
  const marker = '<img src=x onerror=alert(1)>\nprivate content';
  const payload = { client_id: clientId, body: marker };
  assert.equal((await request('/conversation/messages', { method: 'POST', body: payload, headers: { Origin: 'https://example.test' } })).status, 403);
  assert.equal((await request('/conversation/messages', { method: 'POST', body: payload, headers: { 'X-CSRF-Token': '' } })).status, 403);

  const concurrent = await Promise.all([create(payload), create(payload), ...Array.from({ length: 8 }, (_, index) =>
    create({ client_id: randomUUID(), body: `message ${index}` }))]);
  assert.equal(concurrent.filter(result => result.status === 201).length, 9);
  assert.equal(concurrent.filter(result => result.status === 200).length, 1);
  const message = concurrent[0].data.message;
  assert.equal(message.id, concurrent[1].data.message.id);
  assert.equal((await create({ ...payload, body: 'different' })).status, 409);

  await t.test('changes preserve order and independent incoming messages round-trip', async () => {
    const changes = (await request('/conversation/changes?after=0')).data;
    assert.equal(changes.messages.length, 9);
    assert.equal(changes.cursor, '9');
    assert.deepEqual(changes.messages.map(item => Number(item.sequence)), Array.from({ length: 9 }, (_, index) => index + 1));
    const [[stored]] = await pool.execute('SELECT content FROM messaging_message_revisions WHERE message_id = ?', [message.id]);
    assert.equal(stored.content.includes(Buffer.from('private content')), false);

    // This transaction deliberately uses the documented external writer contract, not the web message service.
    const incomingId = randomUUID();
    const incomingBody = 'Content from the independent writer';
    const lookup = parts => createHmac('sha256', Buffer.from(process.env.MMC_EXTERNAL_LOOKUP_KEY, 'base64'))
      .update(JSON.stringify(parts)).digest();
    const inboundDigest = lookup(['operation', 'test-provider', 'stable-external-id', '1']);
    const incomingOperation = () => transaction(async db => {
      const [[conversation]] = await db.query('SELECT id, sequence FROM messaging_conversations FOR UPDATE');
      await db.execute('INSERT INTO messaging_external_operations (identity_id, operation_digest) VALUES (?, ?)', [identity.id, inboundDigest]);
      const seq = (BigInt(conversation.sequence) + 1n).toString();
      await db.execute('UPDATE messaging_conversations SET sequence = ? WHERE id = ?', [seq, conversation.id]);
      await db.execute(`INSERT INTO messaging_messages (id, conversation_id, author_id, client_id, sequence, delivery)
        VALUES (?, ?, ?, ?, ?, 'local')`, [incomingId, conversation.id, identity.user_id, randomUUID(), seq]);
      await db.execute('INSERT INTO messaging_message_revisions VALUES (?, 1, ?)', [incomingId, encryption.sealJson({ body: incomingBody }, `message:${incomingId}:1`)]);
      await db.execute(`INSERT INTO messaging_external_messages (identity_id, message_id, part, reference_digest, reference_content)
        VALUES (?, ?, 0, ?, ?)`, [identity.id, incomingId, lookup(['reference', 'test-provider', 'stable-external-id', '42:1']),
        encryption.sealJson({ reference: '42:1' }, `reference:${identity.id}:${incomingId}:0`)]);
      await db.execute('INSERT INTO messaging_realtime_outbox (conversation_id, sequence, message_id) VALUES (?, ?, ?)', [conversation.id, seq, incomingId]);
    });
    await incomingOperation();
    await assert.rejects(incomingOperation(), { code: 'ER_DUP_ENTRY' });
    const recovered = (await request('/conversation/changes?after=9')).data;
    assert.equal(recovered.messages[0].body, incomingBody);
    assert.equal(recovered.messages[0].mine, false);
    assert.equal(recovered.cursor, '10');
    assert.equal((await request(`/conversation/messages/${incomingId}`, { method: 'DELETE' })).status, 403);
    assert.equal((await request('/conversation/messages?before=9')).data.messages.length, 8);
    assert.equal((await request('/conversation/search', { method: 'POST', body: { search: 'independent writer' } })).data.messages.length, 1);
  });

  await t.test('browser renders message text safely and operates the composer and galleries', { skip: !process.env.MMC_TEST_BROWSER }, async () => {
    const { chromium } = require('playwright-core');
    const browser = await chromium.launch({ executablePath: process.env.MMC_TEST_BROWSER, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
      let websocket;
      let connectionCount = 0;
      await page.routeWebSocket('**/*', socket => {
        websocket = socket;
        const socketId = `${++connectionCount}.123`;
        socket.onMessage(raw => {
          const frame = JSON.parse(String(raw));
          if (frame.event === 'pusher:subscribe') {
            socket.send(JSON.stringify({ event: 'pusher_internal:subscription_succeeded', channel: frame.data.channel, data: '{}' }));
          }
          if (frame.event === 'pusher:ping') socket.send(JSON.stringify({ event: 'pusher:pong', data: '{}' }));
        });
        socket.send(JSON.stringify({ event: 'pusher:connection_established', data: JSON.stringify({ socket_id: socketId, activity_timeout: 30 }) }));
      });
      const browserErrors = [];
      page.on('pageerror', error => browserErrors.push(error.stack || error.message));
      await page.goto(origin + '/');
      await page.getByRole('heading', { name: 'MMC Doc' }).waitFor();
      await page.goto(origin + '/messages');
      await page.getByLabel('Username').fill('test-user');
      await page.getByLabel('Password').fill(password);
      await page.getByRole('button', { name: 'Sign in' }).click();
      await page.getByRole('heading', { name: 'Conversation' }).waitFor();
      await page.getByRole('button', { name: 'Live', exact: true }).waitFor();
      await page.locator('.body').filter({ hasText: '<img src=x onerror=alert(1)>' }).waitFor();
      assert.equal(await page.locator('#timeline img').count(), 0);
      const missed = await create({ client_id: randomUUID(), body: 'Recovered after reconnect' });
      assert.equal(missed.status, 201);
      websocket.close({ code: 4201, reason: 'Simulated reconnect' });
      await page.getByText('Recovered after reconnect').waitFor({ timeout: 15000 });
      assert.ok(connectionCount > 1);
      await page.getByLabel('Message', { exact: true }).fill('Browser smoke message');
      await page.locator('#files').setInputFiles({ name: 'browser.txt', mimeType: 'text/plain', buffer: Buffer.from('browser file') });
      await page.getByRole('button', { name: 'Send' }).click();
      await page.getByText('Pending delivery', { exact: true }).last().waitFor();
      const item = page.locator('.message').filter({ hasText: 'Browser smoke message' });
      await item.getByText('browser.txt').waitFor();
      if (process.env.MMC_TEST_SCREENSHOT) await page.screenshot({ path: process.env.MMC_TEST_SCREENSHOT });
      await page.getByRole('button', { name: 'Documents', exact: true }).click();
      await page.getByText('browser.txt').waitFor();
      const downloadPromise = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Download', exact: true }).click();
      const browserDownload = await downloadPromise;
      assert.equal(browserDownload.suggestedFilename(), 'browser.txt');
      await page.getByRole('button', { name: 'Messages', exact: true }).click();
      await page.setViewportSize({ width: 390, height: 740 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
      await page.getByRole('button', { name: 'Theme' }).click();
      assert.ok(await page.locator('html').getAttribute('data-theme'));
      await page.getByRole('button', { name: 'Sign out' }).click();
      await page.getByRole('button', { name: 'Sign in' }).waitFor();
      assert.deepEqual(browserErrors, []);
    } finally { await browser.close(); }
  });

  await t.test('upload authorizes access, verifies checksum, and preserves original bytes', async () => {
    const bytes = Buffer.concat([Buffer.from('safe synthetic bytes\n'), randomBytes(71)]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const makeUpload = sha => request('/attachments', {
      method: 'POST', body: bytes, headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Metadata': encodeURIComponent(JSON.stringify({ name: 'original.txt', media_type: 'text/plain', caption: 'sample', sha256: sha })),
      },
    });
    assert.equal((await makeUpload('wrong')).status, 400);
    const upload = await makeUpload(sha256);
    assert.equal(upload.status, 201);
    const file = upload.data.attachment;
    assert.equal((await request(`/attachments/${file.id}`, { anonymous: true })).status, 401);
    assert.equal((await request(`/attachments/${randomUUID()}`)).status, 404);
    const download = await request(`/attachments/${file.id}`);
    assert.equal(download.response.headers.get('x-content-sha256'), sha256);
    assert.equal(download.response.headers.get('content-disposition'), "attachment; filename*=UTF-8''original.txt");
    assert.deepEqual(Buffer.from(await download.response.arrayBuffer()), bytes);
    const attached = await create({ client_id: randomUUID(), attachment_ids: [file.id] });
    assert.equal(attached.status, 201);
    assert.equal((await create({ client_id: randomUUID(), attachment_ids: [file.id] })).status, 404);
    assert.equal((await request(`/conversation/messages/${attached.data.message.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await request(`/attachments/${file.id}`)).status, 404);
  });

  await t.test('edits, deletes, and local actions affect the right projections and outboxes', async () => {
    const resource = `/conversation/messages/${message.id}`;
    const patch = body => request(resource, { method: 'PATCH', body });
    const edit = await patch({ action: 'edit', body: 'revision two', revision: 1 });
    assert.equal(edit.data.message.revision, 2);
    assert.equal((await patch({ action: 'edit', body: 'stale', revision: 1 })).status, 409);
    assert.equal((await patch({ action: 'pin', enabled: true })).data.message.pinned, true);
    assert.equal((await patch({ action: 'bookmark', enabled: true })).data.message.bookmarked, true);
    assert.equal((await patch({ action: 'reaction', emoji: '👍' })).data.message.reactions[0].emoji, '👍');
    const operations = (await pool.execute('SELECT operation FROM messaging_integration_outbox WHERE message_id = ? ORDER BY sequence', [message.id]))[0];
    assert.deepEqual(operations.map(row => row.operation), ['message.created', 'message.edited']);
    const deleted = await request(resource, { method: 'DELETE' });
    assert.equal(deleted.data.message.body, null);
    assert.equal(deleted.data.message.pinned, false);
  });

  const session = (await request('/session')).data;
  const auth = body => request('/realtime/authorization', { method: 'POST', body });
  assert.equal((await auth({ channel_name: 'private-mmc-unrelated', socket_id: '1.2' })).status, 403);
  assert.match((await auth({ channel_name: session.realtime.channel, socket_id: '1.2' })).data.auth, /^testkey:[a-f0-9]{64}$/);
  await t.test('transactional publication retries and sends only a cursor to active sessions', async t => {
    const Pusher = require('pusher');
    const { createRealtime } = require('../src/realtime');
    const attempted = [];
    t.mock.method(Pusher.prototype, 'trigger', async (channels, event, data) => {
      attempted.push({ channels, event, data });
      if (attempted.length === 1) throw new Error('simulated provider outage');
    });
    const realtime = createRealtime(config);
    await assert.rejects(realtime.drain(), /provider outage/);
    const [[before]] = await pool.query('SELECT COUNT(*) AS count FROM messaging_realtime_outbox WHERE published_at IS NULL');
    assert.ok(Number(before.count) > 0);
    await realtime.drain();
    assert.deepEqual(attempted[1], attempted[0]);
    assert.deepEqual(attempted[1].channels, [session.realtime.channel]);
    assert.equal(attempted[1].event, 'conversation.updated');
    assert.deepEqual(Object.keys(attempted[1].data), ['cursor']);
    assert.match(attempted[1].data.cursor, /^\d+$/);
    const [[after]] = await pool.query('SELECT COUNT(*) AS count FROM messaging_realtime_outbox WHERE published_at IS NULL');
    assert.equal(Number(after.count), 0);
  });
  assert.equal((await request('/session', { method: 'DELETE' })).status, 200);
  assert.equal((await request('/session')).status, 401);

  const second = await request('/session', { method: 'POST', body: { username: 'test-user', password } });
  cookie = second.response.headers.get('set-cookie').split(';')[0];
  csrf = second.data.csrf_token;
  await pool.query('UPDATE messaging_sessions SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND');
  assert.equal((await request('/conversation/messages')).status, 401);
  let limited;
  for (let index = 0; index < 11; index++) {
    limited = await request('/session', { method: 'POST', body: { username: 'test-user', password: 'wrong' } });
    if (limited.status === 429) break;
    assert.equal(limited.status, 401);
  }
  assert.equal(limited.status, 429);
});
