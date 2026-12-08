ALTER TABLE messaging_users
  ADD COLUMN web_account TINYINT GENERATED ALWAYS AS (CASE WHEN kind = 'web' THEN 1 ELSE NULL END) STORED,
  ADD UNIQUE KEY one_web_account (web_account),
  DROP INDEX kind;

ALTER TABLE messaging_participants ADD KEY participants_by_user (user_id, conversation_id);
ALTER TABLE messaging_participants DROP INDEX user_id;
