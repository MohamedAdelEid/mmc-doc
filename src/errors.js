class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof HttpError) return res.status(error.status).json({ ok: false, error: error.code });
  if (error.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'too_large' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'invalid_json' });
  if (error.type === 'request.aborted') return res.status(400).json({ ok: false, error: 'request_aborted' });
  console.error('MMC Doc request failed');
  res.status(500).json({ ok: false, error: 'server_error' });
}

module.exports = { HttpError, errorHandler };
