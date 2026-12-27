-- Phase 2 review: indexes for the v1 adapter's per-thread and per-tombstone lookups.
-- A thread's sent mail (GET /api/mail/threads/:id), as idx_messages_thread does for received mail.
CREATE INDEX idx_sent_thread ON sent_messages(inbox_id, thread_id);
-- A tombstone by kind and ref: the migration's delta run and the rollback export look these up per row.
CREATE INDEX idx_v1_deletions_ref ON v1_deletions(kind, ref);
