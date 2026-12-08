const { HttpError } = require('./errors');

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const maxSequence = 18446744073709551615n;

function id(value) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new HttpError(400, 'invalid_id');
  return value;
}

function sequence(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value) || BigInt(value) > maxSequence) {
    throw new HttpError(400, 'invalid_cursor');
  }
  return BigInt(value).toString();
}

function string(value, max) {
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, 'invalid_text');
  return value;
}

module.exports = { id, sequence, string };
