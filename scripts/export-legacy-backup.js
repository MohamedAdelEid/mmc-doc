require('dotenv').config({ quiet: true });
const { open } = require('node:fs/promises');
const { resolve, relative, isAbsolute, sep } = require('node:path');
const { verifyBackup } = require('./legacy-backup');
const { createEncryption } = require('../src/crypto');

async function exportBackup() {
  const [source, target] = process.argv.slice(2);
  if (!source || !target) throw new Error('Expected backup source and private output path');
  const directory = resolve('.local/backups');
  const output = resolve(target);
  const inside = relative(directory, output);
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside) || !inside.endsWith('.sql')) {
    throw new Error('Output must be a new SQL file under .local/backups');
  }
  const encryption = createEncryption();
  await verifyBackup(source, encryption);
  const handle = await open(output, 'wx', 0o600);
  try {
    await handle.writeFile("SET NAMES utf8mb4;\nSET time_zone = '+00:00';\nSET SESSION sql_mode = '';\n");
    const result = await verifyBackup(source, encryption, record => handle.writeFile(record.sql + ';\n'));
    await handle.sync();
    console.log(`Verified SQL export: ${result.records} records.`);
  } finally { await handle.close(); }
}

exportBackup().catch(() => {
  console.error('Backup export stopped. Inspect any partial output privately.');
  process.exitCode = 1;
});
