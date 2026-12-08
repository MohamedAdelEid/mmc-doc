const Pusher = require('pusher');
const { pool } = require('./db');
const { HttpError } = require('./errors');

const { channelFor, createPublisher } = require('./realtime-publisher');

function createRealtime(config) {
  const settings = config.pusher;
  const client = settings ? new Pusher({ ...settings, timeout: 8000 }) : null;

  function authorize(session, body) {
    if (!settings) throw new HttpError(503, 'realtime_unavailable');
    const { socket_id: socketId, channel_name: channel } = body || {};
    if (typeof socketId !== 'string' || !/^\d{1,20}\.\d{1,20}$/.test(socketId) || channel !== channelFor(session.id)) {
      throw new HttpError(403, 'subscription_denied');
    }
    return client.authorizeChannel(socketId, channel);
  }

  function clientConfig(session) {
    return settings ? { key: settings.key, cluster: settings.cluster, channel: channelFor(session.id) } : null;
  }

  return { authorize, clientConfig, ...createPublisher(pool, settings, client) };
}

module.exports = { createRealtime };
