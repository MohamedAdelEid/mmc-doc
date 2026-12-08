require('dotenv').config();
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pool } = require('../src/db');

async function migrate() {
  const db = await pool.getConnection();
  try {
    const [[lock]] = await db.query("SELECT GET_LOCK(CONCAT('mmc-migrate-', LEFT(SHA2(DATABASE(),256),32)), 15) AS acquired");
    if (Number(lock.acquired) !== 1) throw new Error('Could not obtain migration lock');
    await db.query('CREATE TABLE IF NOT EXISTS messaging_schema_migrations (name VARCHAR(128) PRIMARY KEY, checksum CHAR(64) NOT NULL, applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3))');
    const directory = path.join(__dirname, '../sql/migrations');
    const names = (await fs.readdir(directory)).filter(name => /^\d+_.*\.sql$/.test(name)).sort();
    for (const name of names) {
      const source = await fs.readFile(path.join(directory, name), 'utf8');
      const sql = source.replace(/\r\n/g, '\n');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const [[previous]] = await db.execute('SELECT checksum FROM messaging_schema_migrations WHERE name = ?', [name]);
      if (previous) {
        if (previous.checksum !== checksum) throw new Error('Applied migration changed');
        continue;
      }
      for (const statement of sql.split(';').map(value => value.trim()).filter(Boolean)) await db.query(statement);
      await db.execute('INSERT INTO messaging_schema_migrations (name, checksum) VALUES (?, ?)', [name, checksum]);
      console.log(`Applied ${name}`);
    }
  } finally {
    db.destroy();
  }
}

migrate().catch(error => {
  console.error('Migration failed', error.code || error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
