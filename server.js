require('dotenv').config();

const path = require('node:path');
const express = require('express');
const { loadConfig } = require('./src/config');
const { createMessaging } = require('./src/routes');
const { HttpError, errorHandler } = require('./src/errors');
const { pool, validateDatabaseConfig } = require('./src/db');

function createApp(config = loadConfig()) {
  const app = express();
  const messaging = createMessaging(config);
  const web = path.join(__dirname, 'public');
  app.disable('x-powered-by');
  if (config.proxy) app.set('trust proxy', config.proxy);

  app.use((req, res, next) => {
    const pusherOrigin = config.pusher ? ` wss://ws-${config.pusher.cluster}.pusher.com` : '';
    res.set({
      'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'${pusherOrigin}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
    });
    if (config.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use('/api/messaging', messaging.router);
  app.use('/api', () => { throw new HttpError(404, 'not_found'); });
  app.get('/messages', (req, res) => res.sendFile(path.join(web, 'messages.html'), { cacheControl: false }));
  app.get('/assets/vendor/pusher.js', (req, res) => res.sendFile(require.resolve('pusher-js/dist/web/pusher.min.js')));
  app.use(express.static(web, { index: 'index.html', redirect: false }));
  app.use((req, res) => res.status(404).type('text').send('Page not found'));
  app.use(errorHandler);
  return { app, ...messaging };
}

if (require.main === module) {
  validateDatabaseConfig();
  const config = loadConfig();
  const { app, startWorkers, stopWorkers } = createApp(config);
  const server = app.listen(config.port, config.host, () => console.log('MMC Doc is listening'));
  startWorkers();
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      stopWorkers();
      server.close(() => void pool.end());
    });
  }
}

module.exports = { createApp };
