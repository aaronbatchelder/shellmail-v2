-- Covers the per-inbox counts taken on every delivery.
CREATE INDEX idx_messages_inbox_sender ON messages(inbox_id, sender_verified, received_at);
