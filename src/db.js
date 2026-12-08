const mysql = require('mysql2/promise');
const host = process.env.DB_HOST || '127.0.0.1';
const loopback = ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase());
const ssl = process.env.DB_TLS_CA || !loopback ? {
  rejectUnauthorized: true,
  verifyIdentity: true,
  ...(process.env.DB_TLS_CA ? { ca: require('node:fs').readFileSync(process.env.DB_TLS_CA) } : {}),
} : undefined;

const pool = mysql.createPool({
  host,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  ssl,
  timezone: 'Z',
  supportBigNumbers: true,
  bigNumberStrings: true,
  connectionLimit: 10,
  queueLimit: 40,
});

pool.on('connection', connection => {
  connection.query("SET time_zone = '+00:00'", error => {
    if (error) connection.destroy();
  });
});

async function transaction(work) {
  const db = await pool.getConnection();
  try {
    await db.beginTransaction();
    const result = await work(db);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

function validateDatabaseConfig(env = process.env) {
  const port = Number(env.DB_PORT || 3306);
  if (!env.DB_USER || !env.DB_NAME || !Number.isInteger(port) || port < 1 || port > 65535 ||
      (env.NODE_ENV === 'production' && !env.DB_PASS)) throw new Error('Invalid database configuration');
}

module.exports = { pool, transaction, validateDatabaseConfig };
