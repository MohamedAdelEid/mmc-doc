const prefix = '/api/messaging';
let token = '';
let conversationId = '';

export class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

export function setToken(value) {
  token = value || '';
}

export function setConversation(id) {
  conversationId = id || '';
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers['X-CSRF-Token'] = token;
  if (conversationId) headers['X-Conversation-Id'] = conversationId;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(prefix + path, { method, headers, signal, body: JSON.stringify(body), cache: 'no-store' });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new ApiError(response.status, data.error || 'request_failed');
  return data;
}

export function transfer(path, { body, metadata, progress, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Canceled', 'AbortError'));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', prefix + path);
    xhr.responseType = 'json';
    if (token) xhr.setRequestHeader('X-CSRF-Token', token);
    if (conversationId) xhr.setRequestHeader('X-Conversation-Id', conversationId);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-File-Metadata', encodeURIComponent(JSON.stringify(metadata)));
    xhr.upload.onprogress = event => progress?.(event.lengthComputable ? Math.round(event.loaded / event.total * 100) : null);
    const abort = () => xhr.abort();
    signal?.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    xhr.onabort = () => reject(new DOMException('Canceled', 'AbortError'));
    xhr.onerror = () => reject(new ApiError(0, 'connection_error'));
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ApiError(xhr.status, xhr.response?.error || 'file_request_failed'));
      } else {
        resolve(xhr.response.attachment);
      }
    };
    xhr.send(body);
  });
}

const labels = {
  invalid_credentials: 'Check your username and password.',
  login_limited: 'Too many sign-in attempts. Try again later.',
  message_changed: 'This message changed. Reopen the editor and try again.',
  attachment_unavailable: 'This attachment is no longer available.',
  message_unavailable: 'This message is no longer available.',
  too_large: 'This file exceeds the upload limit.',
  storage_quota: 'Conversation storage is full.',
  checksum_mismatch: 'The file failed its integrity check. Try again.',
  retry_unavailable: 'This delivery cannot be safely retried.',
  sign_in_required: 'Your session has ended. Sign in again.',
  files_busy: 'File transfers are busy. Try again shortly.',
  forbidden: 'You do not have permission to do that.',
  integrity_failed: 'The downloaded file failed its integrity check.',
};

export function errorText(error, fallback = 'Something went wrong. Try again.') {
  return labels[error?.message] || fallback;
}
