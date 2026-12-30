-- Each code or link is handed over once, and only to an agent that was waiting for it.
-- last_wait_at: the start of the agent's most recent wait on the inbox (wait_for_code, or wait_for_email with
-- a wait). NULL until the first wait: the inbox's created_at counts instead.
ALTER TABLE inboxes ADD COLUMN last_wait_at TEXT;
-- requested: 1 if the message arrived within CODE_GRACE_MINUTES of the inbox's creation or its last wait, else 0.
-- Decided at arrival. The default backfills every message stored before this migration as 0 without rewriting
-- any row (SQLite stores the default once): no older code is ever handed over again.
ALTER TABLE messages ADD COLUMN requested INTEGER NOT NULL DEFAULT 0;
-- delivered_at: when a response first handed over this message's codes or links.
ALTER TABLE messages ADD COLUMN delivered_at TEXT;
-- The latest delivered message per inbox: wait_for_code only considers mail that arrived after it.
CREATE INDEX idx_messages_delivered ON messages(inbox_id) WHERE delivered_at IS NOT NULL;
-- wait_for_code's retry_key: the same key within 10 seconds gets the same found answer again. key_hash is the
-- sha256 of token id, inbox id and key; nothing of the message is stored but its id. Deleted with the inbox,
-- and by retention after an hour.
CREATE TABLE code_retries (
  key_hash TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL,
  email_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_code_retries_inbox ON code_retries(inbox_id);
CREATE INDEX idx_code_retries_created ON code_retries(created_at);
