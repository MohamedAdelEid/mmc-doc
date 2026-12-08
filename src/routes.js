const express = require('express');
const { pipeline } = require('node:stream/promises');
const { HttpError } = require('./errors');
const { createEncryption } = require('./crypto');
const { sessionHandlers } = require('./auth');
const { createMessageService, conversation } = require('./messages');
const { createRealtime } = require('./realtime');
const { createAttachmentService } = require('./attachments');
const { pool } = require('./db');

function createMessaging(config) {
  const router = express.Router();
  const encryption = createEncryption();
  const { login, logout, requireSession } = sessionHandlers(config);
  const messages = createMessageService(encryption, config);
  const attachments = createAttachmentService(encryption, config);
  const realtime = createRealtime(config);
  const selected = req => req.get('x-conversation-id');
  let fileRequests = 0;

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method) && req.get('origin') !== config.origin) {
      throw new HttpError(403, 'origin_rejected');
    }
    next();
  });
  router.use(express.json({ limit: '32kb' }));
  router.post('/session', login);
  router.use(requireSession);
  router.get('/session', (req, res) => res.json({
    ok: true, csrf_token: req.csrfToken, expires_at: req.session.expires_at,
    realtime: realtime.clientConfig(req.session), upload_limit: config.uploadLimit,
    integration_enabled: config.integrationEnabled,
  }));
  router.delete('/session', logout);
  router.get('/conversations', async (req, res) => {
    res.json({ ok: true, conversations: await messages.inbox(pool, req.session.user_id) });
  });
  router.post('/realtime/authorization', async (req, res) => {
    await conversation(pool, req.session.user_id);
    res.json(realtime.authorize(req.session, req.body));
  });
  router.get('/conversation/messages', async (req, res) => {
    const { before, filter } = req.query;
    res.json({ ok: true, ...await messages.history(req.session.user_id, { before, filter }, selected(req)) });
  });
  router.post('/conversation/search', async (req, res) => res.json({ ok: true, ...await messages.history(req.session.user_id, req.body || {}, selected(req)) }));
  router.get('/conversation/changes', async (req, res) => res.json({ ok: true, ...await messages.changes(req.session.user_id, req.query.after, selected(req)) }));
  router.patch('/conversation/read', async (req, res) => {
    await messages.markRead(req.session.user_id, req.body?.cursor, selected(req));
    res.json({ ok: true });
  });
  router.post('/conversation/messages', async (req, res) => {
    const result = await messages.create(req.session.user_id, req.body, selected(req));
    res.status(result.created ? 201 : 200).json({ ok: true, message: result.message });
  });
  router.patch('/conversation/messages/:message_id', async (req, res) => {
    const { action } = req.body || {};
    if (!['edit', 'pin', 'bookmark', 'reaction', 'retry'].includes(action)) throw new HttpError(400, 'invalid_action');
    res.json({ ok: true, message: await messages.update(req.session.user_id, req.params.message_id, action, req.body, selected(req)) });
  });
  router.delete('/conversation/messages/:message_id', async (req, res) => {
    res.json({ ok: true, message: await messages.update(req.session.user_id, req.params.message_id, 'delete', undefined, selected(req)) });
  });

  async function limitFiles(req, res, next) {
    if (fileRequests >= 3) throw new HttpError(429, 'files_busy');
    fileRequests++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      fileRequests--;
    };
    res.once('finish', release);
    res.once('close', release);
    next();
  }

  router.post('/attachments', limitFiles, async (req, res) => {
    if (!req.is('application/octet-stream') || (req.get('content-encoding') && req.get('content-encoding') !== 'identity')) {
      throw new HttpError(415, 'unsupported_content_type');
    }
    let metadata;
    try {
      metadata = JSON.parse(decodeURIComponent(req.get('x-file-metadata') || ''));
    } catch {
      throw new HttpError(400, 'invalid_file_metadata');
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new HttpError(400, 'invalid_file_metadata');
    res.status(201).json({ ok: true, attachment: await attachments.upload(req.session.user_id, req, Number(req.get('content-length')), metadata, selected(req)) });
  });
  router.get('/attachments/:attachment_id', limitFiles, async (req, res) => {
    const file = await attachments.download(req.session.user_id, req.params.attachment_id);
    const inline = req.query.preview === '1' && file.preview_type;
    res.set({
      'Content-Type': inline || 'application/octet-stream',
      'Content-Length': String(file.byte_count),
      'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16)),
      'X-Content-SHA256': file.sha256,
      'X-Preview-Type': file.preview_type,
    });
    if (req.method === 'HEAD') { res.end(); return; }
    await pipeline(file.stream(), res);
  });
  router.delete('/attachments/:attachment_id', async (req, res) => {
    await attachments.expire(req.session.user_id, req.params.attachment_id);
    res.json({ ok: true });
  });

  let timers = [];
  function schedule(work, delay) {
    let running = false;
    let errors = 0;
    let resumeAt = 0;
    const timer = setInterval(async () => {
      if (running || Date.now() < resumeAt) return;
      running = true;
      try {
        await work();
        errors = 0;
      } catch {
        errors = Math.min(errors + 1, 7);
        resumeAt = Date.now() + Math.min(60000, delay * 2 ** errors);
        console.error('MMC Doc background operation failed');
      } finally {
        running = false;
      }
    }, delay);
    timer.unref();
    timers.push(timer);
  }

  function startWorkers() {
    if (config.pusher) schedule(realtime.drain, 1500);
    schedule(async () => {
      await attachments.clean();
      await pool.query("DELETE FROM messaging_sessions WHERE expires_at < UTC_TIMESTAMP(3) - INTERVAL 7 DAY LIMIT 1000");
      await pool.query("DELETE FROM messaging_login_limits WHERE expires_at < UTC_TIMESTAMP(3) LIMIT 1000");
      await pool.query("DELETE FROM messaging_external_enrollments WHERE expires_at < UTC_TIMESTAMP(3) - INTERVAL 7 DAY LIMIT 1000");
    }, 60000);
  }

  function stopWorkers() {
    timers.forEach(clearInterval);
    timers = [];
  }

  return { router, startWorkers, stopWorkers };
}

module.exports = { createMessaging };
