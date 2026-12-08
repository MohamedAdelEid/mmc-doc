require('dotenv').config();
const { randomUUID } = require('node:crypto');
const { transaction, pool } = require('../src/db');
const { usernamePattern } = require('../src/auth');
const { hashPassword } = require('../src/passwords');

async function provision() {
  const username = process.argv[2]?.trim().toLowerCase();
  if (!usernamePattern.test(username || '')) throw new Error('Supply a username with 3–64 lowercase letters, numbers, dots, underscores or hyphens');
  let password = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    password += chunk;
    if (password.length > 258) throw new Error('Password input too long');
  }
  const hash = await hashPassword(password.replace(/\r?\n$/, ''));
  await transaction(async db => {
    const [[existing]] = await db.query("SELECT id FROM messaging_users WHERE kind = 'web' FOR UPDATE");
    if (existing) {
      await db.execute("UPDATE messaging_users SET username = ?, password_hash = ? WHERE id = ?", [username, hash, existing.id]);
      await db.execute('UPDATE messaging_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND revoked_at IS NULL', [existing.id]);
      return;
    }
    const web = randomUUID();
    const external = randomUUID();
    const conversation = randomUUID();
    await db.execute("INSERT INTO messaging_users (id, username, password_hash, kind) VALUES (?, ?, ?, 'web'), (?, NULL, NULL, 'external')", [web, username, hash, external]);
    await db.execute('INSERT INTO messaging_conversations (id) VALUES (?)', [conversation]);
    await db.execute('INSERT INTO messaging_participants (conversation_id, user_id) VALUES (?, ?), (?, ?)', [conversation, web, conversation, external]);
  });
  console.log('Web account provisioned. Existing sessions were revoked.');
}

provision().catch(error => {
  console.error('Provisioning failed', error.code || error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
