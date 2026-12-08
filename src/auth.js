const { createHash, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { pool, transaction } = require('./db');
const { HttpError } = require('./errors');
const { verifyPassword } = require('./passwords');

const digest = value => createHash('sha256').update(value).digest();
const csrfToken = token => digest(`mmc-csrf:${token}`).toString('base64url');
const usernamePattern = /^[a-z0-9_.-]{3,64}$/;
let activeLogins = 0;

async function limitLogin(ip, username) {
  const attempts = await transaction(async db => {
    const counters = [];
    for (const key of [`ip:${ip}`, `account:${username}`]) {
      const bucket = digest(key);
      await db.execute(
        `INSERT INTO messaging_login_limits (bucket, attempts, expires_at)
         VALUES (?, 1, UTC_TIMESTAMP(3) + INTERVAL 15 MINUTE)
         ON DUPLICATE KEY UPDATE attempts = IF(expires_at <= UTC_TIMESTAMP(3), 1, LEAST(attempts + 1, 65535)),
           expires_at = IF(expires_at <= UTC_TIMESTAMP(3), UTC_TIMESTAMP(3) + INTERVAL 15 MINUTE, expires_at)`,
        [bucket],
      );
      const [[row]] = await db.execute('SELECT attempts FROM messaging_login_limits WHERE bucket = ?', [bucket]);
      counters.push(row.attempts);
    }
    return counters;
  });
  if (attempts[0] > 25 || attempts[1] > 10) throw new HttpError(429, 'login_limited');
}

function sessionHandlers(config) {
  const cookie = config.secure ? '__Host-mmc_session' : 'mmc_session';
  const options = { httpOnly: true, secure: config.secure, sameSite: 'strict', path: '/' };

  async function login(req, res) {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!usernamePattern.test(username) || typeof password !== 'string' || password.length > 256) {
      throw new HttpError(401, 'invalid_credentials');
    }
    await limitLogin(req.ip, username);
    if (activeLogins >= 2) throw new HttpError(429, 'login_limited');
    activeLogins++;
    try {
      const [[user]] = await pool.execute(
        "SELECT id, password_hash FROM messaging_users WHERE username = ? AND kind = 'web' AND disabled_at IS NULL",
        [username],
      );
      if (!await verifyPassword(password, user?.password_hash)) throw new HttpError(401, 'invalid_credentials');
      const token = randomBytes(32).toString('base64url');
      const lifetime = config.sessionHours * 3600000;
      await pool.execute(
        'INSERT INTO messaging_sessions (digest, id, user_id, expires_at) VALUES (?, ?, ?, ?)',
        [digest(token), randomUUID(), user.id, new Date(Date.now() + lifetime)],
      );
      res.cookie(cookie, token, { ...options, maxAge: lifetime });
      res.json({ ok: true, csrf_token: csrfToken(token) });
    } finally {
      activeLogins--;
    }
  }

  async function requireSession(req, res, next) {
    const prefix = `${cookie}=`;
    const pair = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(prefix));
    const token = pair?.slice(prefix.length);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(401, 'sign_in_required');
    const [[session]] = await pool.execute(
      `SELECT s.id, s.user_id, s.expires_at
       FROM messaging_sessions s JOIN messaging_users u ON u.id = s.user_id
       WHERE s.digest = ? AND s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3)
         AND u.disabled_at IS NULL AND u.kind = 'web'`,
      [digest(token)],
    );
    if (!session) throw new HttpError(401, 'sign_in_required');
    req.session = session;
    req.csrfToken = csrfToken(token);
    if (!['GET', 'HEAD'].includes(req.method)) {
      const supplied = req.get('x-csrf-token');
      if (!supplied || !/^[A-Za-z0-9_-]{43}$/.test(supplied) ||
          !timingSafeEqual(Buffer.from(supplied), Buffer.from(req.csrfToken))) {
        throw new HttpError(403, 'csrf_rejected');
      }
    }
    next();
  }

  async function logout(req, res) {
    await pool.execute('UPDATE messaging_sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?', [req.session.id]);
    res.clearCookie(cookie, options).json({ ok: true });
  }

  return { login, requireSession, logout };
}

module.exports = { sessionHandlers, usernamePattern };
