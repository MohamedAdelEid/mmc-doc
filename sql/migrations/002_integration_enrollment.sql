CREATE TABLE IF NOT EXISTS messaging_external_enrollments (
  token_digest BINARY(32) PRIMARY KEY,
  user_id CHAR(36) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  identity_digest BINARY(32) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  consumed_at DATETIME(3),
  KEY enrollment_user (user_id, expires_at),
  FOREIGN KEY (user_id) REFERENCES messaging_users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE OR REPLACE SQL SECURITY DEFINER VIEW messaging_realtime_recipients AS
SELECT p.conversation_id, s.id AS session_id
FROM messaging_sessions s
JOIN messaging_participants p ON p.user_id = s.user_id
JOIN messaging_users u ON u.id = s.user_id
WHERE s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3) AND u.disabled_at IS NULL;
