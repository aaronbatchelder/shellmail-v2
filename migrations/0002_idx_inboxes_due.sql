CREATE INDEX idx_inboxes_due ON inboxes(expires_at) WHERE deleted_at IS NULL;
