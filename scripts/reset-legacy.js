require('dotenv').config({ quiet: true });
const { mkdir } = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const mysql = require('mysql2/promise');
const { createEncryption } = require('../src/crypto');
const { createBackup, legacy } = require('./legacy-backup');

let stage = 'target checks';
async function reset() {
  const { DB_HOST, DB_PORT, DB_USER, DB_PASS, DB_NAME, DB_TLS_CA } = process.env;
  if (process.env.MMC_RESET_CONFIRMED !== '1' || process.env.NODE_ENV === 'production' ||
      !DB_HOST || !DB_NAME || !DB_USER || !DB_PASS) throw new Error('Reset preconditions failed');
  const db = await mysql.createConnection({
    host: DB_HOST, port: Number(DB_PORT || 3306), user: DB_USER, password: DB_PASS, database: DB_NAME,
    ssl: { rejectUnauthorized: true, verifyIdentity: true, ...(DB_TLS_CA ? { ca: require('node:fs').readFileSync(DB_TLS_CA) } : {}) },
    dateStrings: true, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true, connectTimeout: 10000,
  });
  try {
    await db.query("SET time_zone = '+00:00'");
    await db.query('SET SESSION lock_wait_timeout = 15');
    const [[current]] = await db.query('SELECT DATABASE() AS db');
    const [tables] = await db.query('SELECT TABLE_NAME AS name, TABLE_TYPE AS kind FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE()');
    const [triggers] = await db.query('SHOW TRIGGERS');
    if (current.db !== DB_NAME || triggers.length || tables.length !== legacy.length ||
      tables.some(row => row.kind !== 'BASE TABLE' || !legacy.includes(row.name))) throw new Error('Target is outside the approved legacy scope');
    const directory = path.resolve('.local/backups');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filename = path.join(directory, `legacy-${randomUUID()}.mmc-backup`);
    stage = 'locked backup and verification';
    await db.query('LOCK TABLES rooms WRITE, messages WRITE');
    const backup = await createBackup(db, filename, createEncryption());
    console.log(`Verified encrypted backup: ${filename} (rooms: ${backup.rows.rooms}, messages: ${backup.rows.messages})`);
    stage = 'table reset';
    await db.query('DROP TABLE messages, rooms');
    console.log('Removed the verified MMC Doc legacy tables.');
  } finally { await db.end(); }
}

reset().catch(error => {
  console.error(`Legacy reset stopped during ${stage} (${error.code || 'verification_failed'}).`);
  process.exitCode = 1;
});
