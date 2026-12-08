const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fingerprints = new WeakMap();
export const emojiChoices = ['👍', '❤️', '😂', '🎉', '🙏', '👀', '🙂', '🔥', '✨', '🙌', '🤔', '😄'];
const deliveryLabels = {
  sending: 'Sending', pending: 'Pending delivery', sent: 'Sent', failed: 'Delivery failed',
  delivered: 'Delivered', local: 'Saved', sending_local: 'Sending', failed_local: 'Send failed',
  uncertain: 'Delivery unconfirmed',
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, run, className = 'quiet') {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', () => { if (!node.dataset.busy) run(node); });
  return node;
}

function attachment(file, actions, gallery) {
  const box = element('div', 'attachment');
  const name = element('strong', 'attachment-name', file.name);
  name.dir = 'auto';
  box.append(name);
  if (file.caption) {
    const caption = element('p', '', file.caption);
    caption.dir = 'auto';
    box.append(caption);
  }
  const image = /^image\/(jpeg|png|gif|webp|avif)$/.test(file.media_type);
  if (image || /^(audio|video)\//.test(file.media_type)) {
    const preview = button('Preview', node => actions.file(file, true, node));
    if (gallery && image && file.byte_count <= 2 * 1048576) {
      const thumbnail = element('img', 'gallery-thumb');
      thumbnail.src = `/api/messaging/attachments/${file.id}?preview=1`;
      thumbnail.alt = '';
      thumbnail.loading = 'lazy';
      thumbnail.addEventListener('error', () => thumbnail.remove(), { once: true });
      preview.classList.add('gallery-preview');
      preview.setAttribute('aria-label', `Preview ${file.name}`);
      preview.prepend(thumbnail);
    }
    box.append(preview);
  }
  box.append(button('Download', node => actions.file(file, false, node)));
  return box;
}

function contextMenu(message, actions) {
  const details = element('details');
  const toggle = element('summary', 'quiet', '⋯');
  toggle.setAttribute('aria-label', 'Message actions');
  const menu = element('div', 'popover');
  details.append(toggle, menu);
  const add = (label, action) => menu.append(button(label, () => {
    details.open = false;
    toggle.focus();
    actions.message(action, message);
  }));

  add('Reply', 'reply');
  if (message.body) { add('Copy text', 'copy'); add('Forward text', 'forward'); }
  add(message.bookmarked ? 'Remove bookmark' : 'Bookmark', 'bookmark');
  add(message.pinned ? 'Unpin' : 'Pin', 'pin');
  if (message.mine) {
    add('Edit', 'edit');
    add('Delete', 'delete');
  }
  const reactionPicker = element('div', 'reactions');
  const mine = message.reactions.find(reaction => reaction.mine)?.emoji;
  for (const emoji of emojiChoices.slice(0, 6)) {
    const reaction = button(emoji, () => {
      details.open = false;
      toggle.focus();
      actions.message('reaction', message, mine === emoji ? '' : emoji);
    }, 'quiet reaction');
    reaction.setAttribute('aria-label', mine === emoji ? `Remove ${emoji} reaction` : `React ${emoji}`);
    reaction.setAttribute('aria-pressed', String(mine === emoji));
    reactionPicker.append(reaction);
  }
  menu.append(reactionPicker);
  details.addEventListener('keydown', event => {
    if (event.key === 'Escape' && details.open) {
      event.stopPropagation();
      details.open = false;
      toggle.focus();
    }
  });
  details.addEventListener('toggle', () => {
    if (!details.open) return;
    for (const other of document.querySelectorAll('.message details[open]')) if (other !== details) other.open = false;
  });
  return details;
}

function messageNode(message, grouped, actions, gallery) {
  const messageTime = new Date(message.created_at);
  const article = element('article', `message${message.mine ? ' mine' : ''}${grouped ? ' grouped' : ''}`);
  article.dataset.message = message.id;
  const header = element('header');
  if (!grouped) header.append(element('span', 'sender', message.mine ? 'You' : 'Participant'));
  if (!message.deleted_at && !message.optimistic) header.append(contextMenu(message, actions));
  if (header.childElementCount) article.append(header);
  const bubble = element('div', 'bubble');
  if (message.reply && !message.deleted_at) {
    const quote = element('blockquote', '', message.reply.body ?? 'Original message unavailable');
    quote.dir = 'auto';
    bubble.append(quote);
  }
  if (message.body || message.deleted_at) {
    const body = element('p', 'body', message.deleted_at ? 'Message deleted' : message.body);
    body.dir = 'auto';
    bubble.append(body);
  }
  if (message.attachments?.length) {
    const files = element('div', 'attachments');
    for (const file of message.attachments) {
      files.append(message.optimistic ? element('span', 'attachment-name', file.name) : attachment(file, actions, gallery));
    }
    bubble.append(files);
  }
  const meta = element('div', 'bubble-meta');
  if (message.forwarded) meta.append(element('span', '', 'Forwarded'));
  if (message.pinned) meta.append(element('span', '', 'Pinned'));
  if (message.edited_at && !message.deleted_at) meta.append(element('span', '', 'Edited'));
  const time = element('time', '', timeFormat.format(messageTime));
  time.dateTime = messageTime.toISOString();
  meta.append(time);
  if (message.delivery) meta.append(element('span', '', deliveryLabels[message.delivery] || ''));
  if (message.delivery === 'failed' || message.delivery === 'failed_local') {
    meta.append(button('Retry', () => actions.message('retry', message)));
  }
  bubble.append(meta);
  if (message.reactions?.length) {
    const list = element('div', 'reactions');
    for (const emoji of new Set(message.reactions.map(reaction => reaction.emoji))) {
      const matches = message.reactions.filter(reaction => reaction.emoji === emoji);
      const mine = matches.some(reaction => reaction.mine);
      const reaction = button(`${emoji} ${matches.length}`, () => actions.message('reaction', message, mine ? '' : emoji), 'quiet reaction');
      reaction.setAttribute('aria-label', `${emoji}, ${matches.length} reactions`);
      reaction.setAttribute('aria-pressed', String(mine));
      list.append(reaction);
    }
    bubble.append(list);
  }
  article.append(bubble);
  return article;
}

export function renderTimeline(target, messages, { unread, empty, actions, gallery }) {
  const focused = document.activeElement?.closest('article[data-message]');
  const existing = new Map(Array.from(target.children, node => [node.dataset.key, node]));
  const desired = [];
  function add(key, fingerprint, create) {
    const previous = existing.get(key);
    const node = fingerprints.get(previous) === fingerprint ? previous : create();
    node.dataset.key = key;
    fingerprints.set(node, fingerprint);
    desired.push(node);
  }
  let previous;
  let day;
  let unreadShown = false;
  for (const message of messages) {
    const created = new Date(message.created_at);
    const date = dateFormat.format(created);
    if (day !== date) {
      day = date;
      add(`day-${message.id}`, date, () => element('div', 'separator', date));
      previous = null;
    }
    if (!unreadShown && unread !== null && !message.mine && BigInt(message.sequence) > BigInt(unread)) {
      add('unread', 'unread', () => element('div', 'separator unread', 'Unread messages'));
      unreadShown = true;
      previous = null;
    }
    const grouped = Boolean(previous && previous.mine === message.mine && !previous.deleted_at && !message.deleted_at &&
      created - new Date(previous.created_at) < 120000);
    add(message.id, JSON.stringify([message, grouped, gallery]), () => messageNode(message, grouped, actions, gallery));
    previous = message;
  }
  if (!desired.length) add('empty', empty, () => element('p', 'empty', empty));
  const keep = new Set(desired);
  for (const node of target.children.length ? Array.from(target.children) : []) if (!keep.has(node)) node.remove();
  desired.forEach((node, index) => {
    if (target.children[index] !== node) target.insertBefore(node, target.children[index] || null);
  });
  if (focused && !focused.isConnected) {
    desired.find(node => node.dataset.key === focused.dataset.key)?.querySelector('summary')?.focus({ preventScroll: true });
  }
}
