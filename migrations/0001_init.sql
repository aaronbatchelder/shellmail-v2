-- migrations/0001_init.sql
CREATE TABLE owners (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  email_verified_at TEXT,
  owner_key_hash TEXT NOT NULL UNIQUE,
  settings_json TEXT,
  intended_use TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE owner_codes (
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (email, purpose)
);

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  token_hash TEXT NOT NULL UNIQUE,
  hash_scheme TEXT NOT NULL DEFAULT 'sha256',
  profile TEXT NOT NULL,
  reader_mode TEXT NOT NULL DEFAULT 'labelled',
  send_quota_daily INTEGER,
  label TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE inboxes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  created_by_token TEXT,
  assigned_token TEXT,
  address TEXT NOT NULL UNIQUE,
  for_domain TEXT,
  keep INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX idx_inboxes_expiry ON inboxes(expires_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  inbox_id TEXT NOT NULL REFERENCES inboxes(id),
  received_at TEXT NOT NULL,
  from_address TEXT,
  from_name TEXT,
  subject TEXT,
  message_id_header TEXT,
  in_reply_to TEXT,
  thread_id TEXT,
  sender_domain TEXT,
  sender_verified INTEGER NOT NULL DEFAULT 0,
  auth_json TEXT,
  size_bytes INTEGER,
  r2_key TEXT,
  flags_json TEXT NOT NULL DEFAULT '[]',
  body_retained INTEGER NOT NULL DEFAULT 1,
  read_at TEXT,
  archived_at TEXT,
  ignored_reported_at TEXT
);
CREATE INDEX idx_messages_inbox ON messages(inbox_id, received_at);

CREATE TABLE extractions (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id),
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  host TEXT,
  ignored_reason TEXT,
  rank INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_extractions_message ON extractions(message_id);

CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  owner_id TEXT,
  token_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  result TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX idx_audit_owner ON audit_log(owner_id, ts);

CREATE TABLE rate_events (
  key TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX idx_rate_events ON rate_events(key, ts);
