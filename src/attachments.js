const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { transaction, pool } = require('./db');
const { HttpError } = require('./errors');
const { id, string } = require('./validation');
const { conversation } = require('./messages');
const { encryptFile, decryptFile } = require('./file-format');

const safeMedia = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4',
  'video/mp4', 'video/webm', 'video/ogg',
]);

function createAttachmentService(encryption, config) {
  const objectPath = fileId => path.join(config.storage, `${id(fileId)}.mmc`);

  async function upload(userId, source, size, info, conversationId) {
    if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(411, 'file_length_required');
    if (size > config.uploadLimit) throw new HttpError(413, 'too_large');
    const name = string(info?.name, 255);
    const caption = string(info?.caption ?? '', 1000);
    if (!name || name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/u.test(name) || !name.isWellFormed()) {
      throw new HttpError(400, 'invalid_filename');
    }
    const mediaType = typeof info.media_type === 'string' && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(info.media_type) &&
      info.media_type.length <= 100 ? info.media_type.toLowerCase() : 'application/octet-stream';
    if (info.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(info.sha256)) throw new HttpError(400, 'checksum_mismatch');
    const fileId = randomUUID();
    const metadata = { name, caption, media_type: mediaType };
    const context = `attachment:${fileId}`;
    await transaction(async db => {
      const current = await conversation(db, userId, true, conversationId);
      const [[row]] = await db.execute(
        "SELECT COALESCE(SUM(byte_count), 0) AS used FROM messaging_attachments WHERE conversation_id = ? AND state != 'expired'", [current.id],
      );
      if (BigInt(row.used) + BigInt(size) > BigInt(config.storageQuota)) throw new HttpError(413, 'storage_quota');
      await db.execute(
        "INSERT INTO messaging_attachments (id, conversation_id, owner_id, metadata, byte_count, state) VALUES (?, ?, ?, ?, ?, 'staging')",
        [fileId, current.id, userId, encryption.sealJson(metadata, `${context}:metadata`), size],
      );
    });
    try {
      await fs.mkdir(config.storage, { recursive: true, mode: 0o700 });
      metadata.sha256 = await encryptFile(`${objectPath(fileId)}.part`, source, size, encryption, `${context}:bytes`, info.sha256);
      await fs.rename(`${objectPath(fileId)}.part`, objectPath(fileId));
      const [result] = await pool.execute(
        "UPDATE messaging_attachments SET state = 'ready', metadata = ? WHERE id = ? AND state = 'staging'",
        [encryption.sealJson(metadata, `${context}:metadata`), fileId],
      );
      if (result.affectedRows !== 1) {
        await fs.rm(objectPath(fileId), { force: true });
        throw new HttpError(409, 'upload_expired');
      }
    } catch (error) {
      await pool.execute("UPDATE messaging_attachments SET state = 'expired' WHERE id = ? AND state = 'staging'", [fileId]).catch(() => {});
      await fs.rm(`${objectPath(fileId)}.part`, { force: true }).catch(() => {});
      if (error.code === 'FILE_CHECKSUM_MISMATCH') throw new HttpError(400, 'checksum_mismatch');
      throw error;
    }
    return { id: fileId, name, caption, media_type: mediaType, byte_count: size };
  }

  async function download(userId, fileId) {
    const [[row]] = await pool.execute(
      `SELECT a.metadata, a.byte_count FROM messaging_attachments a
       JOIN messaging_participants p ON p.conversation_id = a.conversation_id AND p.user_id = ?
       LEFT JOIN messaging_messages m ON m.id = a.message_id
       WHERE a.id = ? AND a.state = 'ready'
        AND ((a.message_id IS NULL AND a.owner_id = ?) OR (m.id IS NOT NULL AND m.deleted_at IS NULL))`,
      [userId, id(fileId), userId],
    );
    if (!row) throw new HttpError(404, 'attachment_unavailable');
    const metadata = encryption.openJson(row.metadata, `attachment:${fileId}:metadata`);
    const object = objectPath(fileId);
    await fs.access(object);
    return {
      stream: () => decryptFile(object, row.byte_count, metadata.sha256, encryption, `attachment:${fileId}:bytes`),
      byte_count: row.byte_count, ...metadata, preview_type: safeMedia.has(metadata.media_type) ? metadata.media_type : '',
    };
  }

  async function expire(userId, fileId) {
    const [result] = await pool.execute(
      "UPDATE messaging_attachments SET state = 'expired' WHERE id = ? AND owner_id = ? AND message_id IS NULL AND state = 'ready'",
      [id(fileId), userId],
    );
    if (!result.affectedRows) throw new HttpError(404, 'attachment_unavailable');
  }

  async function clean() {
    await pool.query(`UPDATE messaging_attachments SET state = 'expired' WHERE message_id IS NULL
      AND state IN ('ready','staging') AND created_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY LIMIT 100`);
    const [files] = await pool.query("SELECT id FROM messaging_attachments WHERE state = 'expired' AND message_id IS NULL LIMIT 100");
    for (const file of files) {
      await fs.rm(objectPath(file.id), { force: true });
      await fs.rm(`${objectPath(file.id)}.part`, { force: true });
      await pool.execute("DELETE FROM messaging_attachments WHERE id = ? AND state = 'expired' AND message_id IS NULL", [file.id]);
    }
  }

  return { upload, download, expire, clean };
}

module.exports = { createAttachmentService };
