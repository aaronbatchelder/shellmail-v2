-- Phase 2 review: indexes for the v1 adapter's per-thread and per-tombstone lookups.
-- A thread's sent mail (GET /api/mail/threads/:id), as idx_messages_thread does for received mail.
CREATE INDEX idx_sent_thread ON sent_messages(inbox_id, thread_id);
