-- Abuse controls: site opt-outs, blocked owners, and a per-site count of inboxes that ended without mail.

-- A site that asked ShellMail not to create inboxes for it, by registrable domain (baseDomain in
-- src/lib/domains.ts: login.acme.com and acme.com are both acme.com). 'well_known': verified by POST /v2/optout
-- fetching https://<site>/.well-known/shellmail-optout. 'manual': added by an operator (scripts/site-optout.mjs).
-- POST /v2/inboxes refuses a `for` on an opted-out site with 403 site_opted_out. Inboxes made before stay as they are.
CREATE TABLE site_optouts (
  site TEXT PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('well_known', 'manual')),
  created_at TEXT NOT NULL
);

-- owners.tier gains 'blocked' (scripts/block-owner.mjs). authenticate() in src/policy.ts accepts only 'verified'
-- owners (and unexpired 'unclaimed' ones for agent tokens), so a blocked owner's key and tokens stop at once.
ALTER TABLE owners ADD COLUMN blocked_at TEXT;

-- Operator actions (scripts/block-owner.mjs): one global log, apart from audit_log. An owner's audit_log rows are
-- pruned by its own audit_retention_days and shown to it in GET /v2/audit; these are neither, and retention never
-- deletes them, so a blocked owner can't shorten the record of its block. owner_id is the owner acted on.
CREATE TABLE admin_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action LIKE 'admin.%'),
  owner_id TEXT,
  target TEXT,
  detail_json TEXT
);
CREATE INDEX idx_admin_log_owner ON admin_log(owner_id, ts);

-- Per site and UTC day: how many anchored inboxes ended (expired or were deleted, counted once when first purged),
-- how many of those got no mail at all from their site, and how many owners they added: an inbox adds one only
-- when its owner had no other inbox for the site counted in the last 30 days (src/site-signal.ts), so the warning
-- can need distinct owners. Counts only: no inbox, owner or address, not even hashed. Rows older than 31 days are
-- deleted by retention. Read by POST /v2/inboxes to warn that a site may refuse ShellMail addresses.
CREATE TABLE site_mail_outcomes (
  site TEXT NOT NULL,
  day TEXT NOT NULL,
  ended INTEGER NOT NULL DEFAULT 0,
  no_mail INTEGER NOT NULL DEFAULT 0,
  owners INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site, day)
);
-- When the inbox was counted in site_mail_outcomes (or passed over), so a purge that runs again counts it once.
ALTER TABLE inboxes ADD COLUMN site_outcome_at TEXT;
