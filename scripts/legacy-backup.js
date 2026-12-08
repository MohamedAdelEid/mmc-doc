const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { createInterface } = require('node:readline');
const mysql = require('mysql2');

const legacy = ['rooms', 'messages'];
const aad = line => `legacy-sql-backup:${line}`;

async function verifyBackup(filename, encryption, consume = async () => {}) {
  const input = createReadStream(filename);
  const lines = createInterface({ input, crlfDelay: Infinity });
  const digest = createHash('sha256');
  let index = 0;
  let footer;
  try {
    for await (const line of lines) {
      if (footer) throw new Error('Unexpected backup content after footer');
      const raw = encryption.open(Buffer.from(line, 'base64'), aad(index++));
      const record = JSON.parse(raw.toString('utf8'));
      if (record.type === 'complete') footer = record;
      else {
        digest.update(raw).update('\n');
        await consume(record);
      }
    }
    if (!footer || index !== footer.records + 1 || digest.digest('hex') !== footer.sha256) throw new Error('Backup verification failed');
    return footer;
  } finally {
    lines.close();
    input.destroy();
  }
}

async function createBackup(db, filename, encryption) {
  const file = await fs.open(filename, 'wx', 0o600);
  const digest = createHash('sha256');
  const rows = {};
  let index = 0;
  const record = async (value, include = true) => {
    const raw = JSON.stringify(value);
    if (include) digest.update(raw).update('\n');
    await file.writeFile(encryption.seal(raw, aad(index++)).toString('base64') + '\n');
  };
  try {
    for (const table of legacy) {
      const [[definition]] = await db.query(`SHOW CREATE TABLE \`${table}\``);
      const [[total]] = await db.query(`SELECT COUNT(*) AS total FROM \`${table}\``);
      await record({ type: 'ddl', table, sql: definition['Create Table'] });
      let after = '0';
      let count = 0;
      for (;;) {
        const [page] = await db.execute(`SELECT * FROM \`${table}\` WHERE id > CAST(? AS UNSIGNED) ORDER BY id LIMIT 250`, [after]);
        if (!page.length) break;
        const columns = Object.keys(page[0]);
        const sql = mysql.format('INSERT INTO ?? (??) VALUES ?', [table, columns, page.map(row => columns.map(column => row[column]))]);
        await record({ type: 'insert', table, sql });
        count += page.length;
        after = String(page.at(-1).id);
      }
      if (String(count) !== String(total.total)) throw new Error('Backup row count mismatch');
      rows[table] = count;
    }
    await record({ type: 'complete', records: index, rows, sha256: digest.digest('hex') }, false);
    await file.sync();
  } finally { await file.close(); }
  const result = await verifyBackup(filename, encryption);
  if (JSON.stringify(result.rows) !== JSON.stringify(rows)) throw new Error('Backup verification count mismatch');
  return result;
}

module.exports = { legacy, createBackup, verifyBackup };
