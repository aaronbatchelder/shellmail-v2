-- The no-signup first run (Stage A): device-flow sessions and the unclaimed owner tier.
-- An unclaimed owner is created by POST /v2/start. It has a placeholder email on .invalid (refused by POST
-- /v2/owners), an owner key hash nobody holds, and expires 72 h after creation unless its human approves.
ALTER TABLE owners ADD COLUMN tier TEXT NOT NULL DEFAULT 'verified';   -- 'verified' | 'unclaimed'
ALTER TABLE owners ADD COLUMN unclaimed_expires_at TEXT;               -- set only while tier = 'unclaimed'
ALTER TABLE owners ADD COLUMN origin_client TEXT;                      -- "<channel>/<version>", strict pattern, no PII
CREATE INDEX idx_owners_unclaimed ON owners(tier, unclaimed_expires_at);

CREATE TABLE start_sessions (
  id TEXT PRIMARY KEY,                 -- ses_...
  secret_hash TEXT NOT NULL UNIQUE,    -- sha256 of the session secret the agent polls with
  user_code TEXT NOT NULL UNIQUE,      -- 8 chars of BCDFGHJKLMNPQRSTVWXZ, stored without the dash
  email TEXT,                          -- the address the sign-in link went to (typed by the human; never the agent's)
  status TEXT NOT NULL,                -- 'pending' | 'approved' | 'denied' | 'expired'
  owner_id TEXT REFERENCES owners(id), -- the unclaimed owner, then whichever owner approved
  token_id TEXT REFERENCES tokens(id), -- the session's agent token (derived from the session secret)
  client TEXT,                         -- "<channel>/<version>", strict pattern
  country TEXT,                        -- the requester's two-letter country, shown on the approval page
  ip_bucket TEXT NOT NULL,             -- HMAC of the /32 or /64, never a raw IP
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,            -- created_at + 72 h
  approved_at TEXT,
  decision_id TEXT,                    -- nonce of the approve or deny that won, guarding its batch
  demo_sent_at TEXT,                   -- POST /v2/demo/send, once per session
  link_sent_at TEXT,                   -- the first sign-in link; later ones may go only to the same email
  browser_hash TEXT                    -- sha256 of the cookie set in the browser that asked for the link
);
CREATE INDEX idx_start_sessions_expiry ON start_sessions(expires_at);
CREATE INDEX idx_start_sessions_token ON start_sessions(token_id);
CREATE INDEX idx_start_sessions_owner ON start_sessions(owner_id);
