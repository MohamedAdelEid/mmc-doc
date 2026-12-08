const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const derive = require('node:util').promisify(scrypt);
const parameters = { N: 65536, r: 8, p: 2, maxmem: 80 * 1024 * 1024 };
const dummy = `scrypt-v1:${Buffer.alloc(16).toString('hex')}:${Buffer.alloc(32).toString('hex')}`;

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 14 || password.length > 256) {
    throw new Error('Password must have 14–256 characters');
  }
  const salt = randomBytes(16);
  const hash = await derive(password, salt, 32, parameters);
  return `scrypt-v1:${salt.toString('hex')}:${hash.toString('hex')}`;
}

async function verifyPassword(password, encoded) {
  const valid = typeof encoded === 'string' && /^scrypt-v1:[0-9a-f]{32}:[0-9a-f]{64}$/.test(encoded);
  const [, salt, hash] = (valid ? encoded : dummy).split(':');
  const actual = await derive(password, Buffer.from(salt, 'hex'), 32, parameters);
  return timingSafeEqual(actual, Buffer.from(hash, 'hex')) && valid;
}

module.exports = { hashPassword, verifyPassword };
