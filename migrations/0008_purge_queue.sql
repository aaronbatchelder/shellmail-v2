-- Inboxes with mail a purge may have missed. Retention retries these instead of scanning messages for them.
CREATE TABLE purge_queue (
  inbox_id TEXT PRIMARY KEY,
  queued_at TEXT NOT NULL
);
-- Leftovers from before the queue.
INSERT INTO purge_queue (inbox_id, queued_at)
  SELECT DISTINCT m.inbox_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM messages m JOIN inboxes i ON i.id = m.inbox_id WHERE i.deleted_at IS NOT NULL;
