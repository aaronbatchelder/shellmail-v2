-- The owner's token list filters by owner.
CREATE INDEX idx_tokens_owner ON tokens(owner_id);
