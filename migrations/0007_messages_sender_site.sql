-- The sender's registrable domain, computed at ingest, so SQL can apply the same trust rule as the Worker.
-- Rows stored before this column are NULL and are not trusted for a site. The trust rule is applied per row
-- within one inbox (idx_messages_inbox), so it needs no index of its own.
ALTER TABLE messages ADD COLUMN sender_site TEXT;
