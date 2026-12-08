CREATE TABLE IF NOT EXISTS messaging_users (
  id CHAR(36) PRIMARY KEY,
  username VARCHAR(64) UNIQUE,
  password_hash VARCHAR(255),
  kind ENUM('web','external') NOT NULL UNIQUE,
  disabled_at DATETIME(3),
  CHECK ((kind = 'web' AND username IS NOT NULL AND password_hash IS NOT NULL)
      OR (kind = 'external' AND username IS NULL AND password_hash IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_conversations (
  id CHAR(36) PRIMARY KEY,
  sequence BIGINT UNSIGNED NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_participants (
  conversation_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL UNIQUE,
  read_sequence BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY (conversation_id) REFERENCES messaging_conversations(id),
  FOREIGN KEY (user_id) REFERENCES messaging_users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_sessions (
  digest BINARY(32) PRIMARY KEY,
  id CHAR(36) NOT NULL UNIQUE,
  user_id CHAR(36) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  revoked_at DATETIME(3),
  KEY sessions_expiry (expires_at),
  FOREIGN KEY (user_id) REFERENCES messaging_users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_login_limits (
  bucket BINARY(32) PRIMARY KEY,
  attempts INT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  KEY login_limits_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_messages (
  id CHAR(36) PRIMARY KEY,
  conversation_id CHAR(36) NOT NULL,
  author_id CHAR(36) NOT NULL,
  client_id CHAR(36) NOT NULL,
  request_digest BLOB,
  sequence BIGINT UNSIGNED NOT NULL,
  reply_to_id CHAR(36),
  forwarded_from_id CHAR(36),
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  edited_at DATETIME(3),
  deleted_at DATETIME(3),
  pinned_at DATETIME(3),
  delivery ENUM('pending','sending','sent','failed','uncertain','delivered','local') NOT NULL,
  UNIQUE (conversation_id, author_id, client_id),
  UNIQUE (conversation_id, sequence),
  UNIQUE (conversation_id, id),
  FOREIGN KEY (conversation_id, author_id) REFERENCES messaging_participants(conversation_id, user_id),
  FOREIGN KEY (conversation_id, reply_to_id) REFERENCES messaging_messages(conversation_id, id),
  FOREIGN KEY (conversation_id, forwarded_from_id) REFERENCES messaging_messages(conversation_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_message_revisions (
  message_id CHAR(36) NOT NULL,
  revision INT UNSIGNED NOT NULL,
  content MEDIUMBLOB NOT NULL,
  PRIMARY KEY (message_id, revision),
  FOREIGN KEY (message_id) REFERENCES messaging_messages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_attachments (
  id CHAR(36) PRIMARY KEY,
  conversation_id CHAR(36) NOT NULL,
  owner_id CHAR(36) NOT NULL,
  message_id CHAR(36),
  metadata BLOB NOT NULL,
  byte_count INT UNSIGNED NOT NULL,
  state ENUM('staging','ready','expired') NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY attachments_expiry (state, message_id, created_at),
  FOREIGN KEY (conversation_id, owner_id) REFERENCES messaging_participants(conversation_id, user_id),
  FOREIGN KEY (conversation_id, message_id) REFERENCES messaging_messages(conversation_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_reactions (
  message_id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  content BLOB NOT NULL,
  PRIMARY KEY (message_id, user_id),
  FOREIGN KEY (message_id) REFERENCES messaging_messages(id),
  FOREIGN KEY (user_id) REFERENCES messaging_users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_bookmarks (
  user_id CHAR(36) NOT NULL,
  message_id CHAR(36) NOT NULL,
  PRIMARY KEY (user_id, message_id),
  FOREIGN KEY (message_id) REFERENCES messaging_messages(id),
  FOREIGN KEY (user_id) REFERENCES messaging_users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_external_identities (
  id CHAR(36) PRIMARY KEY,
  user_id CHAR(36) NOT NULL UNIQUE,
  provider VARCHAR(32) NOT NULL,
  identity_digest BINARY(32) NOT NULL,
  identity_content BLOB NOT NULL,
  revoked_at DATETIME(3),
  UNIQUE (provider, identity_digest),
  FOREIGN KEY (user_id) REFERENCES messaging_users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_external_messages (
  identity_id CHAR(36) NOT NULL,
  message_id CHAR(36) NOT NULL,
  part SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  reference_digest BINARY(32) NOT NULL,
  reference_content BLOB NOT NULL,
  PRIMARY KEY (identity_id, message_id, part),
  UNIQUE (identity_id, reference_digest),
  FOREIGN KEY (identity_id) REFERENCES messaging_external_identities(id),
  FOREIGN KEY (message_id) REFERENCES messaging_messages(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_external_operations (
  identity_id CHAR(36) NOT NULL,
  operation_digest BINARY(32) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (identity_id, operation_digest),
  FOREIGN KEY (identity_id) REFERENCES messaging_external_identities(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_integration_outbox (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  conversation_id CHAR(36) NOT NULL,
  message_id CHAR(36) NOT NULL,
  sequence BIGINT UNSIGNED NOT NULL,
  operation ENUM('message.created','message.edited','message.deleted') NOT NULL,
  revision INT UNSIGNED NOT NULL,
  status ENUM('pending','processing','succeeded','failed','uncertain') NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  available_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  lease_token CHAR(36),
  lease_until DATETIME(3),
  error_code VARCHAR(64),
  UNIQUE (conversation_id, sequence),
  KEY integration_due (status, available_at, id),
  FOREIGN KEY (conversation_id, message_id) REFERENCES messaging_messages(conversation_id, id),
  FOREIGN KEY (message_id, revision) REFERENCES messaging_message_revisions(message_id, revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS messaging_realtime_outbox (
  conversation_id CHAR(36) NOT NULL,
  sequence BIGINT UNSIGNED NOT NULL,
  message_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  published_at DATETIME(3),
  PRIMARY KEY (conversation_id, sequence),
  KEY realtime_unpublished (published_at, conversation_id, sequence),
  FOREIGN KEY (conversation_id, message_id) REFERENCES messaging_messages(conversation_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
