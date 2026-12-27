-- The per-owner cap and inbox listing filter by owner, then by deleted and expired.
CREATE INDEX idx_inboxes_owner ON inboxes(owner_id, deleted_at, expires_at);
