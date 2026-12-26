-- Magic sign-in links for the approval page reuse owner_codes with purpose = 'link'. code_hash is the sha256
-- of a 32-character random token, looked up by hash; session_id says which start session it approves.
ALTER TABLE owner_codes ADD COLUMN session_id TEXT;
CREATE INDEX idx_owner_codes_hash ON owner_codes(code_hash);

-- An agent added to an existing account through a sign-in link is on probation (at most 3 live inboxes)
-- until the owner confirms it from the notice mailed to them, or for 24 h. notice_hash is the sha256 of
-- that notice link's token; the link can revoke the agent until notice_expires_at (30 days).
ALTER TABLE tokens ADD COLUMN probation_until TEXT;
ALTER TABLE tokens ADD COLUMN notice_hash TEXT;
ALTER TABLE tokens ADD COLUMN notice_expires_at TEXT;
CREATE INDEX idx_tokens_notice ON tokens(notice_hash);
