-- The approval page's address: /go/<token>, where the token is HMAC(RATE_KEY_SECRET, label + session id), 32
-- base32 characters (src/start.ts verifyTokenFor). The user code is not part of it: the human types the code on
-- the page. Only sha256 of the token is stored, for lookup; poll derives the token again from the session id.
-- Sessions from before this column have no hash, so their old /go/<user code> pages are not found.
ALTER TABLE start_sessions ADD COLUMN verify_hash TEXT;
CREATE UNIQUE INDEX idx_start_sessions_verify ON start_sessions(verify_hash);
