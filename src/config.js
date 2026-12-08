const path = require('node:path');

function integer(env, name, fallback, max) {
  const value = Number(env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${name}`);
  return value;
}

function loadConfig(env = process.env) {
  let origin;
  try { origin = new URL(env.APP_ORIGIN || 'http://localhost:3847'); } catch { throw new Error('APP_ORIGIN must be an HTTP(S) origin'); }
  if (origin.pathname !== '/' || origin.username || origin.password || origin.search || origin.hash || !['http:', 'https:'].includes(origin.protocol)) {
    throw new Error('APP_ORIGIN must be an HTTP(S) origin');
  }
  const production = env.NODE_ENV === 'production';
  const secure = origin.protocol === 'https:';
  if (!secure && (production || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) {
    throw new Error('HTTPS is required outside local development');
  }
  const pusher = { appId: env.PUSHER_APP_ID, key: env.PUSHER_KEY, secret: env.PUSHER_SECRET, cluster: env.PUSHER_CLUSTER, useTLS: true };
  const pusherFields = [pusher.appId, pusher.key, pusher.secret, pusher.cluster];
  if ((production || pusherFields.some(Boolean)) && (!pusherFields.every(Boolean) || !/^[a-z0-9]+$/.test(pusher.cluster || ''))) {
    throw new Error('Invalid Pusher configuration');
  }
  const defaultStorage = path.resolve(__dirname, '../.private-storage');
  const storage = path.resolve(env.MMC_STORAGE_PATH || defaultStorage);
  const publicPath = path.resolve(__dirname, '../public');
  const relative = path.relative(publicPath, storage);
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('MMC_STORAGE_PATH must be outside public');
  }
  return {
    origin: origin.origin, secure, production, storage,
    port: integer(env, 'PORT', 3847, 65535),
    host: env.HOST || '127.0.0.1',
    proxy: env.TRUST_PROXY || false,
    uploadLimit: integer(env, 'MMC_UPLOAD_LIMIT_MIB', 20, 2048) * 1024 * 1024,
    storageQuota: integer(env, 'MMC_STORAGE_QUOTA_MIB', 512, 1048576) * 1024 * 1024,
    sessionHours: integer(env, 'MMC_SESSION_HOURS', 12, 168),
    integrationEnabled: env.MMC_INTEGRATION_ENABLED === 'true',
    pusher: pusher.appId ? pusher : null,
  };
}

module.exports = { loadConfig };
