const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { transaction } = require('./db');
const { HttpError } = require('./errors');
const { id, sequence, string } = require('./validation');

const messageContext = (id, revision) => `message:${id}:${revision}`;
const MAX_ATTACHMENTS = 8;

async function conversation(db, userId, lock = false, conversationId) {
  const selected = conversationId === undefined ? '' : ' AND c.id = ?';
  const [[row]] = await db.execute(
    `SELECT c.id, c.sequence, p.read_sequence
     FROM messaging_participants p JOIN messaging_conversations c ON c.id = p.conversation_id
     WHERE p.user_id = ?${selected} ORDER BY c.id LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    conversationId === undefined ? [userId] : [userId, id(conversationId)],
  );
  if (!row) throw new HttpError(404, 'conversation_unavailable');
  return row;
}

async function spaceForEvent(db, current) {
  const next = (BigInt(current.sequence) + 1n).toString();
  await db.execute('UPDATE messaging_conversations SET sequence = ? WHERE id = ?', [next, current.id]);
  return next;
}

async function publishEvent(db, current, seq, messageId) {
  await db.execute('INSERT INTO messaging_realtime_outbox (conversation_id, sequence, message_id) VALUES (?, ?, ?)', [current.id, seq, messageId]);
}

async function enqueue(db, current, seq, message, operation) {
  await db.execute(
    `INSERT INTO messaging_integration_outbox (conversation_id, sequence, message_id, operation, revision)
     VALUES (?, ?, ?, ?, ?)`,
    [current.id, seq, message.id, operation, message.revision],
  );
}

const messageColumns = `m.id, m.client_id, m.author_id, m.sequence, m.revision, m.created_at, m.edited_at, m.deleted_at,
  m.pinned_at, m.delivery, m.reply_to_id, m.forwarded_from_id, r.content, q.deleted_at AS reply_deleted,
  qr.content AS reply_content, q.revision AS reply_revision, b.message_id AS bookmark_id`;

const messageJoins = `
  JOIN messaging_message_revisions r ON r.message_id = m.id AND r.revision = m.revision
  LEFT JOIN messaging_messages q ON q.id = m.reply_to_id
  LEFT JOIN messaging_message_revisions qr ON qr.message_id = q.id AND qr.revision = q.revision
  LEFT JOIN messaging_bookmarks b ON b.message_id = m.id AND b.user_id = ?`;

function createMessageService(encryption, config) {
  async function inbox(db, userId) {
    const [rows] = await db.execute(
      `SELECT p.conversation_id AS id, i.id AS identity_id, i.identity_content,
         EXISTS (SELECT 1 FROM messaging_messages m WHERE m.conversation_id = p.conversation_id
           AND m.sequence > p.read_sequence AND m.author_id <> ? AND m.deleted_at IS NULL) AS unread,
         (SELECT m.created_at FROM messaging_messages m WHERE m.conversation_id = p.conversation_id
           ORDER BY m.sequence DESC LIMIT 1) AS last_activity
       FROM messaging_participants p JOIN messaging_participants peer
         ON peer.conversation_id = p.conversation_id AND peer.user_id <> p.user_id
       JOIN messaging_external_identities i ON i.user_id = peer.user_id AND i.revoked_at IS NULL
       JOIN messaging_users u ON u.id = peer.user_id AND u.disabled_at IS NULL
       WHERE p.user_id = ? ORDER BY last_activity DESC, p.conversation_id`,
      [userId, userId],
    );
    return rows.map(row => {
      const { display_name, username } = encryption.openJson(row.identity_content, `identity:${row.identity_id}`);
      return { id: row.id, name: display_name || (username && `@${username}`) || 'Telegram contact',
        username: username || null, unread: Boolean(row.unread) };
    });
  }

  async function view(db, rows, userId) {
    if (!rows.length) return [];
    const ids = rows.filter(row => !row.deleted_at).map(row => row.id);
    const placeholders = ids.map(() => '?').join(',');
    const [attachments] = ids.length ? await db.execute(
      `SELECT id, message_id, metadata, byte_count FROM messaging_attachments
       WHERE message_id IN (${placeholders}) AND state = 'ready' ORDER BY created_at, id`, ids,
    ) : [[]];
    const [reactions] = ids.length ? await db.execute(
      `SELECT message_id, user_id, content FROM messaging_reactions WHERE message_id IN (${placeholders})`, ids,
    ) : [[]];

    return rows.map(row => ({
      id: row.id,
      client_id: row.author_id === userId ? row.client_id : undefined,
      mine: row.author_id === userId,
      sequence: String(row.sequence),
      revision: row.revision,
      created_at: row.created_at,
      edited_at: row.edited_at,
      deleted_at: row.deleted_at,
      pinned: Boolean(row.pinned_at && !row.deleted_at),
      bookmarked: Boolean(row.bookmark_id && !row.deleted_at),
      forwarded: Boolean(row.forwarded_from_id),
      delivery: row.author_id === userId && !row.deleted_at ? row.delivery : undefined,
      body: row.deleted_at ? null : encryption.openJson(row.content, messageContext(row.id, row.revision)).body,
      reply: row.reply_to_id ? {
        id: row.reply_to_id,
        body: row.reply_deleted || row.deleted_at ? null :
          encryption.openJson(row.reply_content, messageContext(row.reply_to_id, row.reply_revision)).body.slice(0, 160),
      } : null,
      attachments: attachments.filter(file => file.message_id === row.id).map(file => {
        const { name, caption, media_type } = encryption.openJson(file.metadata, `attachment:${file.id}:metadata`);
        return { id: file.id, name, caption, media_type, byte_count: file.byte_count };
      }),
      reactions: reactions.filter(reaction => reaction.message_id === row.id).map(reaction => ({
        mine: reaction.user_id === userId,
        emoji: encryption.openJson(reaction.content, `reaction:${row.id}:${reaction.user_id}`).emoji,
      })),
    }));
  }

  async function get(db, conversationId, userId, messageId) {
    const [rows] = await db.execute(
      `SELECT ${messageColumns} FROM messaging_messages m ${messageJoins} WHERE m.conversation_id = ? AND m.id = ?`,
      [userId, conversationId, messageId],
    );
    return (await view(db, rows, userId))[0];
  }

  async function history(userId, input, conversationId) {
    const before = input.before === undefined ? null : sequence(input.before);
    const filter = input.filter || 'all';
    if (!['all', 'pinned', 'bookmarked', 'media', 'documents'].includes(filter)) throw new HttpError(400, 'invalid_filter');
    const search = input.search === undefined ? '' : string(input.search, 160).trim().toLocaleLowerCase();
    return transaction(async db => {
      const current = await conversation(db, userId, false, conversationId);
      const filters = {
        all: '',
        pinned: ' AND m.pinned_at IS NOT NULL AND m.deleted_at IS NULL',
        bookmarked: ' AND b.message_id IS NOT NULL AND m.deleted_at IS NULL',
        media: " AND m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM messaging_attachments a WHERE a.message_id = m.id AND a.state = 'ready')",
        documents: " AND m.deleted_at IS NULL AND EXISTS (SELECT 1 FROM messaging_attachments a WHERE a.message_id = m.id AND a.state = 'ready')",
      };
      const limit = search || ['media', 'documents'].includes(filter) ? 50 : 30;
      const [rows] = await db.execute(
        `SELECT ${messageColumns} FROM messaging_messages m ${messageJoins}
         WHERE m.conversation_id = ?${before === null ? '' : ' AND m.sequence < CAST(? AS UNSIGNED)'}${filters[filter]}
         ORDER BY m.sequence DESC LIMIT ${limit + 1}`,
        before === null ? [userId, current.id] : [userId, current.id, before],
      );
      const more = rows.length > limit;
      const page = rows.slice(0, limit);
      let messages = await view(db, page, userId);
      if (search) messages = messages.filter(message => [message.body, ...message.attachments.flatMap(file => [file.name, file.caption])]
        .some(value => value?.toLocaleLowerCase().includes(search)));
      if (filter === 'media' || filter === 'documents') {
        messages = messages.map(message => ({
          ...message,
          attachments: message.attachments.filter(file => /^(image|audio|video)\//.test(file.media_type) === (filter === 'media')),
        })).filter(message => message.attachments.length);
      }
      return {
        messages: messages.reverse(),
        before: more ? String(page.at(-1).sequence) : null,
        cursor: String(current.sequence),
        read_cursor: String(current.read_sequence),
      };
    });
  }

  async function changes(userId, after, conversationId) {
    after = sequence(after);
    return transaction(async db => {
      const current = await conversation(db, userId, false, conversationId);
      if (BigInt(after) > BigInt(current.sequence)) throw new HttpError(400, 'invalid_cursor');
      const [events] = await db.execute(
        `SELECT sequence, message_id FROM messaging_realtime_outbox
         WHERE conversation_id = ? AND sequence > CAST(? AS UNSIGNED) ORDER BY sequence LIMIT 101`, [current.id, after],
      );
      const page = events.slice(0, 100);
      const ids = [...new Set(page.map(event => event.message_id))];
      const [rows] = ids.length ? await db.execute(
        `SELECT ${messageColumns} FROM messaging_messages m ${messageJoins}
         WHERE m.conversation_id = ? AND m.id IN (${ids.map(() => '?').join(',')})`,
        [userId, current.id, ...ids],
      ) : [[]];
      const projections = new Map((await view(db, rows, userId)).map(message => [message.id, message]));
      return {
        messages: ids.map(messageId => projections.get(messageId)).filter(Boolean),
        cursor: String(page.at(-1)?.sequence ?? after),
        more: events.length > 100,
      };
    });
  }

  async function create(userId, input = {}, conversationId) {
    const clientId = id(input.client_id);
    const replyTo = input.reply_to_id == null ? null : id(input.reply_to_id);
    const forwardedFrom = input.forwarded_from_id == null ? null : id(input.forwarded_from_id);
    const body = string(input.body ?? '', 8000).trim();
    const files = input.attachment_ids ?? [];
    if (!Array.isArray(files) || files.length > MAX_ATTACHMENTS || files.some(file => id(file) !== file) ||
        new Set(files).size !== files.length || (!body && !files.length && !forwardedFrom) ||
        (forwardedFrom && (body || files.length || replyTo))) throw new HttpError(400, 'invalid_message');
    const requestDigest = createHash('sha256').update(JSON.stringify([body, replyTo, forwardedFrom, files])).digest();
    return transaction(async db => {
      const current = await conversation(db, userId, true, conversationId);
      const [[existing]] = await db.execute(
        'SELECT id, request_digest FROM messaging_messages WHERE conversation_id = ? AND author_id = ? AND client_id = ?',
        [current.id, userId, clientId],
      );
      if (existing) {
        if (!existing.request_digest || !timingSafeEqual(requestDigest, encryption.open(existing.request_digest, `request:${existing.id}`))) {
          throw new HttpError(409, 'submission_conflict');
        }
        return { created: false, message: await get(db, current.id, userId, existing.id) };
      }
      const referenced = replyTo || forwardedFrom;
      let text = body;
      if (referenced) {
        const source = await get(db, current.id, userId, referenced);
        if (!source || source.deleted_at) throw new HttpError(404, 'message_unavailable');
        if (forwardedFrom) {
          if (!source.body) throw new HttpError(422, 'forward_text_required');
          text = source.body;
        }
      }
      const messageId = randomUUID();
      const seq = await spaceForEvent(db, current);
      const [[recipient]] = config.integrationEnabled ? await db.execute(
        `SELECT i.id FROM messaging_external_identities i
         JOIN messaging_participants p ON p.user_id = i.user_id AND p.conversation_id = ?
         JOIN messaging_users u ON u.id = i.user_id AND u.kind = 'external' AND u.disabled_at IS NULL
         WHERE i.revoked_at IS NULL`, [current.id],
      ) : [[]];
      if (config.integrationEnabled && conversationId && !recipient) throw new HttpError(404, 'conversation_unavailable');
      await db.execute(
        `INSERT INTO messaging_messages (id, conversation_id, author_id, client_id, request_digest, sequence,
         reply_to_id, forwarded_from_id, delivery) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [messageId, current.id, userId, clientId, encryption.seal(requestDigest, `request:${messageId}`), seq,
          replyTo, forwardedFrom, recipient ? 'pending' : 'local'],
      );
      for (const file of files) {
        const [result] = await db.execute(
          `UPDATE messaging_attachments SET message_id = ? WHERE id = ? AND conversation_id = ?
           AND owner_id = ? AND message_id IS NULL AND state = 'ready'`,
          [messageId, file, current.id, userId],
        );
        if (result.affectedRows !== 1) throw new HttpError(404, 'attachment_unavailable');
      }
      await db.execute('INSERT INTO messaging_message_revisions VALUES (?, 1, ?)',
        [messageId, encryption.sealJson({ body: text }, messageContext(messageId, 1))]);
      if (recipient) await enqueue(db, current, seq, { id: messageId, revision: 1 }, 'message.created');
      await publishEvent(db, current, seq, messageId);
      return { created: true, message: await get(db, current.id, userId, messageId) };
    });
  }

  async function update(userId, messageId, action, input = {}, conversationId) {
    id(messageId);
    return transaction(async db => {
      const current = await conversation(db, userId, true, conversationId);
      const message = await get(db, current.id, userId, messageId);
      if (!message || message.deleted_at) throw new HttpError(404, 'message_unavailable');
      if (['edit', 'delete', 'retry'].includes(action) && !message.mine) throw new HttpError(403, 'forbidden');
      let operation;
      if (action === 'edit') {
        const body = string(input.body, 8000).trim();
        if (!body && !message.attachments.length) throw new HttpError(400, 'invalid_message');
        if (input.revision !== message.revision) throw new HttpError(409, 'message_changed');
        if (body === message.body) return message;
        message.revision++;
        await db.execute('INSERT INTO messaging_message_revisions VALUES (?, ?, ?)',
          [messageId, message.revision, encryption.sealJson({ body }, messageContext(messageId, message.revision))]);
        await db.execute('UPDATE messaging_messages SET revision = ?, edited_at = UTC_TIMESTAMP(3) WHERE id = ?', [message.revision, messageId]);
        operation = 'message.edited';
      } else if (action === 'delete') {
        await db.execute('UPDATE messaging_messages SET deleted_at = UTC_TIMESTAMP(3), pinned_at = NULL WHERE id = ?', [messageId]);
        operation = 'message.deleted';
      } else if (action === 'pin' && typeof input.enabled === 'boolean') {
        await db.execute('UPDATE messaging_messages SET pinned_at = IF(?, UTC_TIMESTAMP(3), NULL) WHERE id = ?', [input.enabled, messageId]);
      } else if (action === 'bookmark' && typeof input.enabled === 'boolean') {
        if (input.enabled) await db.execute('INSERT IGNORE INTO messaging_bookmarks VALUES (?, ?)', [userId, messageId]);
        else await db.execute('DELETE FROM messaging_bookmarks WHERE user_id = ? AND message_id = ?', [userId, messageId]);
      } else if (action === 'reaction') {
        const emoji = string(input.emoji, 16);
        if (emoji && !/^\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*$/u.test(emoji)) {
          throw new HttpError(400, 'invalid_reaction');
        }
        if (emoji) {
          await db.execute(
            'INSERT INTO messaging_reactions VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE content = VALUES(content)',
            [messageId, userId, encryption.sealJson({ emoji }, `reaction:${messageId}:${userId}`)],
          );
        } else await db.execute('DELETE FROM messaging_reactions WHERE message_id = ? AND user_id = ?', [messageId, userId]);
      } else if (action === 'retry') {
        const [result] = await db.execute(
          `UPDATE messaging_integration_outbox SET status = 'pending', attempts = 0, available_at = UTC_TIMESTAMP(3), error_code = NULL
           WHERE message_id = ? AND operation = 'message.created' AND status = 'failed'`, [messageId],
        );
        if (result.affectedRows !== 1) throw new HttpError(409, 'retry_unavailable');
        await db.execute("UPDATE messaging_messages SET delivery = 'pending' WHERE id = ?", [messageId]);
      } else throw new HttpError(400, 'invalid_action');

      const seq = await spaceForEvent(db, current);
      if (operation && message.delivery !== 'local') await enqueue(db, current, seq, message, operation);
      await publishEvent(db, current, seq, messageId);
      return get(db, current.id, userId, messageId);
    });
  }

  async function markRead(userId, cursor, conversationId) {
    cursor = sequence(cursor);
    return transaction(async db => {
      const current = await conversation(db, userId, true, conversationId);
      if (BigInt(cursor) > BigInt(current.sequence)) throw new HttpError(400, 'invalid_cursor');
      await db.execute('UPDATE messaging_participants SET read_sequence = GREATEST(read_sequence, CAST(? AS UNSIGNED)) WHERE conversation_id = ? AND user_id = ?',
        [cursor, current.id, userId]);
    });
  }

  return { inbox, history, changes, create, update, markRead };
}

module.exports = { conversation, createMessageService, messageContext };
