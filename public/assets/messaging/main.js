import { api, setToken, setConversation, errorText } from './api.js';
import { connectRealtime } from './realtime.js';
import { createFiles } from './files.js';
import { renderTimeline, emojiChoices } from './view.js';

const $ = id => document.getElementById(id);
const scroll = $('scroll');
const body = $('body');
const history = new Map();
const filtered = new Map();
const pending = new Map();
let active = false;
let generation = 0;
let viewGeneration = 0;
let cursor = '0';
let readCursor = '0';
let unread = null;
let before = null;
let filteredBefore = null;
let filter = 'all';
let query = '';
let loadingOlder = false;
let syncRunning = false;
let syncAgain = false;
let composing = false;
let context = null;
let disconnect = () => {};
let expireTimer;
let readTimer;
let searchTimer;
let refreshTimer;
let inboxTimer;
let selectedContact;
const nearBottom = () => scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 85;
const isHistory = () => filter === 'all' && !query;
const sort = (a, b) => BigInt(a.sequence) < BigInt(b.sequence) ? -1 : BigInt(a.sequence) > BigInt(b.sequence) ? 1 : 0;
const ordered = source => [...source.values()].sort(sort);

function notify(message = '') {
  $('thread-error').hidden = !message;
  $('thread-error').textContent = message;
}
function status(state, text) {
  $('connection').dataset.state = state;
  $('connection').textContent = text;
}
function failure(error, fallback) {
  if (error.status === 401) signedOut('Your session has ended. Sign in again.');
  else notify(errorText(error, fallback));
}
const files = createFiles({ notify, unauthorized: () => signedOut('Sign in again to access your files.') });

function renderInbox(conversations) {
  const links = conversations.map(contact => {
    const link = document.createElement('a');
    link.href = `/messages?conversation=${encodeURIComponent(contact.id)}`;
    if (contact.id === selectedContact) link.setAttribute('aria-current', 'page');
    const name = document.createElement('span');
    name.dir = 'auto';
    name.textContent = contact.name;
    link.append(name);
    if (contact.unread) link.dataset.unread = '';
    if (contact.username) {
      const username = document.createElement('small');
      username.textContent = `@${contact.username}`;
      link.append(username);
    }
    return link;
  });
  $('inbox').replaceChildren(...links);
  $('inbox-empty').hidden = Boolean(links.length);
  const current = conversations.find(contact => contact.id === selectedContact);
  $('thread-contact').textContent = current?.name || '';
  $('thread-contact').hidden = !current;
  $('compose').hidden = !current;
}

function refreshInbox() {
  clearTimeout(inboxTimer);
  const run = generation;
  inboxTimer = setTimeout(async () => {
    try {
      const { conversations } = await api('/conversations');
      if (generation !== run || !active) return;
      if (!selectedContact && conversations.length) {
        location.replace(`/messages?conversation=${encodeURIComponent(conversations[0].id)}`);
        return;
      }
      renderInbox(conversations);
    } catch (error) { if (generation === run && error.status === 401) failure(error); }
  }, 100);
}

function clearContext() {
  context = null;
  $('compose-context').hidden = true;
  $('send').textContent = 'Send ↗';
  $('add-files').disabled = false;
  $('record').disabled = false;
}

function signedOut(message = '') {
  active = false;
  generation++;
  viewGeneration++;
  clearTimeout(expireTimer);
  clearTimeout(readTimer);
  clearTimeout(searchTimer);
  clearTimeout(refreshTimer);
  clearTimeout(inboxTimer);
  disconnect();
  disconnect = () => {};
  setToken('');
  setConversation('');
  selectedContact = undefined;
  renderInbox([]);
  history.clear();
  filtered.clear();
  pending.clear();
  syncRunning = false;
  syncAgain = false;
  loadingOlder = false;
  composing = false;
  $('send').disabled = false;
  filter = 'all';
  query = '';
  $('search').value = '';
  cursor = '0';
  readCursor = '0';
  unread = null;
  before = null;
  filteredBefore = null;
  body.value = '';
  clearContext();
  notify();
  files.reset();
  $('timeline').replaceChildren();
  $('jump').hidden = true;
  $('conversation').hidden = true;
  $('logout').hidden = true;
  $('boot').hidden = true;
  $('sign-in').hidden = false;
  $('login-error').textContent = message;
}

function render({ bottom = false, retainHeight = false } = {}) {
  const offset = scroll.scrollHeight - scroll.scrollTop;
  const list = isHistory() ? [...ordered(history), ...[...pending.values()].map(item => item.message)] : ordered(filtered);
  renderTimeline($('timeline'), list, {
    unread: isHistory() ? unread : null,
    empty: query ? 'No matching messages' : isHistory() ? 'No messages yet' : 'Nothing in this view yet',
    actions: { message: action, file: files.open },
    gallery: filter === 'media',
  });
  $('older').hidden = (isHistory() ? before : filteredBefore) === null;
  if (bottom) scroll.scrollTop = scroll.scrollHeight;
  else if (retainHeight) scroll.scrollTop = scroll.scrollHeight - offset;
}

function merge(messages, initial = false) {
  const floor = ordered(history)[0]?.sequence;
  for (const message of messages) {
    const matched = message.client_id && pending.delete(message.client_id);
    if (initial || !floor || matched || history.has(message.id) || BigInt(message.sequence) >= BigInt(floor)) history.set(message.id, message);
  }
  const updated = new Map(messages.map(message => [message.id, message]));
  for (const message of history.values()) {
    const target = updated.get(message.reply?.id);
    if (target) message.reply.body = target.deleted_at ? null : target.body.slice(0, 160);
  }
}

function markRead() {
  if (!active || !isHistory() || !nearBottom() || document.visibilityState !== 'visible' || BigInt(cursor) <= BigInt(readCursor)) return;
  clearTimeout(readTimer);
  const run = generation;
  readTimer = setTimeout(async () => {
    const value = cursor;
    if (!active || run !== generation || !isHistory() || !nearBottom() || document.visibilityState !== 'visible') return;
    try {
      await api('/conversation/read', { method: 'PATCH', body: { cursor: value } });
      if (run === generation) { readCursor = value; refreshInbox(); }
    } catch (error) { if (run === generation && error.status === 401) failure(error); }
  }, 500);
}

async function sync() {
  if (!active) return;
  refreshInbox();
  if (!selectedContact) return;
  if (syncRunning) { syncAgain = true; return; }
  syncRunning = true;
  const run = generation;
  let changed = false;
  try {
    let more;
    do {
      syncAgain = false;
      const result = await api(`/conversation/changes?after=${cursor}`);
      if (!active || run !== generation) return;
      const follow = isHistory() && nearBottom();
      const previous = cursor;
      cursor = result.cursor;
      more = result.more;
      if (result.messages.length) {
        if (!follow && isHistory() && unread === null && result.messages.some(message => !message.mine && BigInt(message.sequence) > BigInt(previous))) unread = previous;
        merge(result.messages);
        changed = true;
        if (isHistory()) {
          render({ bottom: follow });
          if (!follow && result.messages.some(message => BigInt(message.sequence) > BigInt(previous))) $('jump').hidden = false;
        }
      }
    } while (more || syncAgain);
    if (changed && !isHistory()) {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => loadView().catch(failure), 100);
    }
    markRead();
  } catch (error) {
    if (run === generation) failure(error, 'Could not refresh messages. Use the connection control to retry.');
  } finally {
    if (run === generation) syncRunning = false;
  }
}

async function loadView() {
  const run = ++viewGeneration;
  loadingOlder = false;
  $('older').disabled = false;
  $('jump').hidden = true;
  for (const button of $('filters').querySelectorAll('button')) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  if (isHistory()) { render({ bottom: true }); markRead(); return; }
  filtered.clear();
  filteredBefore = null;
  $('older').hidden = true;
  const loading = document.createElement('p');
  loading.className = 'empty';
  loading.textContent = 'Loading…';
  $('timeline').replaceChildren(loading);
  await loadPage(run, false);
}

async function loadPage(run = viewGeneration, older = true) {
  if (!active || loadingOlder) return;
  const normal = isHistory();
  let previous = normal ? before : filteredBefore;
  if (older && previous === null) return;
  const oldestVisible = normal ? ordered(history)[0]?.id : null;
  const anchor = oldestVisible ? document.getElementById('timeline').querySelector(`[data-message="${oldestVisible}"]`) : null;
  const anchorTop = anchor?.getBoundingClientRect().top;
  loadingOlder = true;
  $('older').disabled = true;
  try {
    let result;
    let scans = 0;
    do {
      const params = {};
      if (previous !== null) params.before = previous;
      if (!normal) params.filter = filter;
      result = query ? await api('/conversation/search', { method: 'POST', body: { ...params, search: query } })
        : await api(`/conversation/messages?${new URLSearchParams(params)}`);
      if (!active || run !== viewGeneration) return;
      previous = result.before;
      scans++;
    } while (!result.messages.length && previous && scans < 4);
    if (normal) {
      before = result.before;
      for (const message of result.messages) if (!history.has(message.id)) history.set(message.id, message);
    } else {
      filteredBefore = result.before;
      for (const message of result.messages) filtered.set(message.id, message);
    }
    render();
    if (normal && anchor?.isConnected) scroll.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  } catch (error) {
    if (run === viewGeneration) failure(error, 'Could not load this page of messages.');
  } finally {
    if (run === viewGeneration) {
      loadingOlder = false;
      $('older').disabled = false;
    }
  }
}

async function start() {
  const run = ++generation;
  try {
    const session = await api('/session');
    if (run !== generation) return;
    setToken(session.csrf_token);
    const { conversations } = await api('/conversations');
    if (run !== generation) return;
    const requested = new URLSearchParams(location.search).get('conversation');
    selectedContact = conversations.find(contact => contact.id === requested)?.id || conversations[0]?.id;
    setConversation(selectedContact);
    renderInbox(conversations);
    const initial = selectedContact ? await api('/conversation/messages') : { cursor: '0', before: null, read_cursor: '0', messages: [] };
    if (run !== generation) return;
    cursor = initial.cursor;
    before = initial.before;
    readCursor = initial.read_cursor;
    unread = initial.messages.some(message => !message.mine && BigInt(message.sequence) > BigInt(readCursor)) ? readCursor : null;
    merge(initial.messages, true);
    active = true;
    files.setLimit(session.upload_limit);
    files.setEnabled(true);
    $('sign-in').hidden = true;
    $('boot').hidden = true;
    $('conversation').hidden = false;
    $('logout').hidden = false;
    await loadView();
    if (run !== generation) return;
    expireTimer = setTimeout(() => signedOut('Your session has ended. Sign in again.'), Math.max(0, new Date(session.expires_at) - Date.now()));
    void connectRealtime(session.realtime, { status: (state, label) => { if (run === generation) status(state, label); }, changed: () => { if (run === generation) void sync(); }, unauthorized: () => { if (run === generation) signedOut(); } })
      .then(close => { if (run === generation) disconnect = close; else close(); })
      .catch(() => { if (run === generation) status('offline', 'Live updates unavailable'); });
    void sync();
  } catch (error) {
    if (run === generation) signedOut(error.status === 401 ? '' : errorText(error, 'Private messages could not load.'));
  }
}

async function send(entry) {
  if (entry.sending) return;
  const run = generation;
  entry.sending = true;
  entry.message.delivery = 'sending_local';
  if (isHistory()) render({ bottom: true });
  try {
    const result = await api('/conversation/messages', { method: 'POST', body: entry.payload });
    if (run !== generation) return;
    if (!history.has(result.message.id)) merge([result.message], true);
    if (isHistory()) render({ bottom: nearBottom() });
    void sync();
  } catch (error) {
    if (run !== generation) return;
    if (pending.has(entry.payload.client_id)) {
      entry.message.delivery = 'failed_local';
      failure(error, 'The message could not be sent. Use Retry on the message.');
      if (isHistory()) render();
    }
  } finally { entry.sending = false; }
}

function draft(payload, attachments = [], quoted = null, previewBody = payload.body) {
  const entry = { payload, sending: false, message: {
    id: payload.client_id, client_id: payload.client_id, sequence: cursor, created_at: new Date().toISOString(),
    mine: true, optimistic: true, body: previewBody, attachments, reply: quoted, reactions: [], forwarded: Boolean(payload.forwarded_from_id),
  } };
  pending.set(payload.client_id, entry);
  void send(entry);
}

async function mutate(message, patch, method = 'PATCH') {
  const run = generation;
  await api(`/conversation/messages/${message.id}`, { method, body: patch });
  if (run !== generation) return;
  await sync();
}

async function waitForDelete() {
  const dialog = $('confirm');
  if (dialog.open) return false;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'delete'), { once: true }));
}

async function action(name, message, value) {
  if (!active) return;
  notify();
  try {
    switch (name) {
      case 'copy': await navigator.clipboard.writeText(message.body); return;
      case 'reply':
      case 'edit':
        if (composing) return;
        if (context?.kind === 'edit' && name === 'reply') body.value = context.saved;
        context = { kind: name, message, saved: context?.kind === 'edit' ? context.saved : body.value };
        $('compose-context').hidden = false;
        $('context-text').textContent = `${name === 'edit' ? 'Editing' : 'Replying to'} · ${message.body || 'Attachment'}`;
        if (name === 'edit') {
          body.value = message.body;
          $('send').textContent = 'Save edit';
        } else $('send').textContent = 'Send ↗';
        files.setEnabled(name !== 'edit');
        body.focus();
        return;
      case 'forward':
        if (!isHistory()) { filter = 'all'; query = ''; $('search').value = ''; await loadView(); }
        draft({ client_id: crypto.randomUUID(), forwarded_from_id: message.id }, [], null, message.body);
        return;
      case 'delete':
        if (await waitForDelete()) await mutate(message, undefined, 'DELETE');
        return;
      case 'pin':
      case 'bookmark': await mutate(message, { action: name, enabled: !message[name === 'pin' ? 'pinned' : 'bookmarked'] }); return;
      case 'reaction': await mutate(message, { action: name, emoji: value }); return;
      case 'retry':
        if (message.optimistic) { const entry = pending.get(message.client_id); if (entry) void send(entry); }
        else await mutate(message, { action: 'retry' });
        return;
    }
  } catch (error) { failure(error); }
}

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button');
  submit.disabled = true;
  $('login-error').textContent = '';
  try {
    await api('/session', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
    form.reset();
    await start();
  } catch (error) { $('login-error').textContent = errorText(error, 'Sign-in failed. Try again.'); }
  finally { submit.disabled = false; }
});
$('logout').addEventListener('click', async () => {
  try { await api('/session', { method: 'DELETE' }); signedOut(); }
  catch (error) { failure(error, 'Sign-out could not be confirmed. Try again.'); }
});

$('compose').addEventListener('submit', async event => {
  event.preventDefault();
  if (!active || composing) return;
  const run = generation;
  composing = true;
  $('send').disabled = true;
  notify();
  try {
    const text = body.value.trim();
    const current = context;
    if (current?.kind === 'edit') {
      await mutate(current.message, { action: 'edit', body: text, revision: current.message.revision });
      if (run !== generation) return;
      body.value = current.saved;
      clearContext();
      files.setEnabled(true);
      return;
    }
    const prepared = await files.prepare();
    if (run !== generation || (!text && !prepared.attachments.length)) return;
    if (!isHistory()) { filter = 'all'; query = ''; $('search').value = ''; await loadView(); }
    if (run !== generation) return;
    const quoted = current?.message;
    body.value = '';
    clearContext();
    prepared.consume();
    draft({
      client_id: crypto.randomUUID(), body: text, reply_to_id: quoted?.id,
      attachment_ids: prepared.attachments.map(file => file.id),
    }, prepared.attachments, quoted ? { id: quoted.id, body: quoted.body } : null);
  } catch (error) {
    if (run === generation) failure(error, 'An attachment could not upload. Send again to retry it.');
  } finally {
    if (run === generation) { composing = false; $('send').disabled = false; }
  }
});
$('cancel-context').addEventListener('click', () => {
  if (composing) return;
  if (context?.kind === 'edit') body.value = context.saved;
  clearContext();
  files.setEnabled(true);
  body.focus();
});
$('filters').addEventListener('click', event => {
  const button = event.target.closest('button[data-filter]');
  if (!button || !active) return;
  filter = button.dataset.filter;
  void loadView();
});
function search() {
  clearTimeout(searchTimer);
  if (!active) return;
  query = $('search').value.trim();
  void loadView();
}
$('search-form').addEventListener('submit', event => { event.preventDefault(); search(); });
$('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 300); });
$('older').addEventListener('click', () => void loadPage());
$('jump').addEventListener('click', () => {
  $('jump').hidden = true;
  render({ bottom: true });
  markRead();
});
scroll.addEventListener('scroll', () => {
  if (!active) return;
  if (scroll.scrollTop < 65 && scroll.scrollHeight > scroll.clientHeight) void loadPage();
  if (nearBottom()) { $('jump').hidden = true; markRead(); }
}, { passive: true });
$('connection').addEventListener('click', () => void sync());
window.addEventListener('online', () => void sync());
window.addEventListener('pageshow', event => { if (event.persisted) void sync(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void sync(); });

body.addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    $('compose').requestSubmit();
  }
  if (event.key === 'Escape' && context) $('cancel-context').click();
});
for (const emoji of emojiChoices) {
  const button = document.createElement('button');
  button.className = 'quiet';
  button.type = 'button';
  button.textContent = emoji;
  button.addEventListener('click', () => {
    body.setRangeText(emoji, body.selectionStart, body.selectionEnd, 'end');
    $('emoji').open = false;
    body.focus();
  });
  $('emoji-list').append(button);
}
try {
  const theme = localStorage.getItem('mmc_theme');
  if (['light', 'dark'].includes(theme)) document.documentElement.dataset.theme = theme;
} catch {}
$('theme').addEventListener('click', () => {
  const current = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const theme = current === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('mmc_theme', theme); } catch {}
});
document.addEventListener('click', event => {
  if (!event.target.closest('details')) for (const item of document.querySelectorAll('details[open]')) item.open = false;
});

void start();
