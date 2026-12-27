-- Phase 2: Full tokens, the v1 adapter, minimal Outbound, and mail migrated from v1.
-- Follows Stage A's 0010 and 0011 (the no-signup first run); it touches none of their tables or columns.
-- 'v1' for addresses migrated from ShellMail v1: the only ones POST /api/recover serves, and the only ones
-- the rollback export copies back.
ALTER TABLE inboxes ADD COLUMN origin TEXT NOT NULL DEFAULT 'v2';
-- Days a message is kept (v1 kept mail 7 days). NULL: for the inbox's lifetime.
ALTER TABLE inboxes ADD COLUMN message_ttl_days INTEGER;
-- A token has at most one persistent address: the one the v1 paths act on.
CREATE UNIQUE INDEX idx_inboxes_v1_address ON inboxes(assigned_token)
  WHERE keep = 1 AND assigned_token IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX idx_inboxes_ttl ON inboxes(message_ttl_days) WHERE message_ttl_days IS NOT NULL AND deleted_at IS NULL;
-- A migrated token's v1 plan ('free', 'shell' or 'reef'): shown by /api/auth/status, and the ceiling for its quota.
ALTER TABLE tokens ADD COLUMN v1_plan TEXT;
-- Set after repeated hard bounces or complaints; sending stays refused until an operator clears it.
ALTER TABLE tokens ADD COLUMN send_suspended_at TEXT;
CREATE INDEX idx_messages_thread ON messages(inbox_id, thread_id);
-- Kept so a reply sent from v2 can carry a correct References header (RFC 5322 section 3.6.4).
ALTER TABLE messages ADD COLUMN references_header TEXT;
-- Bodies of mail copied from v1. Mail v2 receives keeps its raw message in R2 instead.
CREATE TABLE v1_bodies (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  v1_id TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT
);
CREATE TABLE sent_messages (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL REFERENCES tokens(id),
  owner_id TEXT NOT NULL REFERENCES owners(id),
  inbox_id TEXT NOT NULL REFERENCES inboxes(id),
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT,
  message_id_header TEXT NOT NULL,
  in_reply_to TEXT,
  reply_to_email TEXT,
  thread_id TEXT,
  provider_id TEXT,
  -- pending (quota reserved, provider not yet answered), sent, failed, bounced (permanent), bounced_soft, complained
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sent_token ON sent_messages(token_id, created_at);
CREATE INDEX idx_sent_inbox ON sent_messages(inbox_id, created_at);
CREATE INDEX idx_sent_provider ON sent_messages(provider_id);
-- For the per-owner and service-wide daily send caps.
CREATE INDEX idx_sent_owner ON sent_messages(owner_id, created_at);
CREATE INDEX idx_sent_created ON sent_messages(created_at);
CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  token_id TEXT REFERENCES tokens(id),
  url TEXT NOT NULL,
  -- Kept so deliveries can be signed.
  secret TEXT NOT NULL,
  format TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- Set when the URL or secret is changed through v2: the migration's delta run then leaves the row alone.
  v2_changed_at TEXT
);
CREATE UNIQUE INDEX idx_webhooks_v1_token ON webhooks(token_id) WHERE format = 'v1';
-- What users deleted from migrated data after cutover, so a rollback to v1 does not bring it back.
-- kind 'mail': ref is the v1 message id. kind 'address' and 'webhook': ref is the address.
CREATE TABLE v1_deletions (
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);
CREATE INDEX idx_v1_deletions_ts ON v1_deletions(deleted_at);
-- POST /api/recover: the reissued token takes over the address at its first use, and only then is this
-- (the old) token revoked, so a stranger who knows an address and its recovery email cannot cut a working
-- agent off.
ALTER TABLE tokens ADD COLUMN replaces_token_id TEXT;
-- Set when v2 changes a migrated token (owner PATCH or revoke, recovery, suspension): the delta run of the
-- migration then never overwrites it with v1's older state.
ALTER TABLE tokens ADD COLUMN v2_changed_at TEXT;
-- Operator opt-in for new Full tokens (FULL_TOKEN_POLICY, src/outbound.ts). Migrated owners get 1.
ALTER TABLE owners ADD COLUMN full_tokens_allowed INTEGER NOT NULL DEFAULT 0;
-- Every local part v1 ever handed out that was live or still held (v1 held deleted names 14 days). Loaded
-- by the owner before cutover (docs/cutover-runbook.md, A) and kept: no one may choose these names.
CREATE TABLE v1_reserved_names (
  local TEXT PRIMARY KEY,
  reason TEXT NOT NULL
);
-- Plain text of mail in persistent Full-token inboxes, capped, for v1's search (which matches bodies).
CREATE TABLE search_text (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  body TEXT NOT NULL
);
