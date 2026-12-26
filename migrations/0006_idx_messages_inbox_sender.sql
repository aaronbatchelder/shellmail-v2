-- Counts an inbox's recent unverified mail on every unverified delivery.
CREATE INDEX idx_messages_inbox_sender ON messages(inbox_id, sender_verified, received_at);
