-- Magic sign-in links for the approval page reuse owner_codes with purpose = 'link'. code_hash is the sha256
-- of a 32-character random token, looked up by hash; session_id says which start session it approves.
ALTER TABLE owner_codes ADD COLUMN session_id TEXT;
CREATE INDEX idx_owner_codes_hash ON owner_codes(code_hash);
