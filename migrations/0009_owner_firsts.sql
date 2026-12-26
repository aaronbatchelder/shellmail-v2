-- When an owner first created an inbox and first got a code back, for the first_inbox and first_code
-- counters (src/metrics.ts). Set once, by a conditional update, so concurrent requests count it once.
-- Owners who already had either are backfilled, so they are not counted as new.
ALTER TABLE owners ADD COLUMN first_inbox_at TEXT;
ALTER TABLE owners ADD COLUMN first_code_at TEXT;
UPDATE owners SET first_inbox_at = (SELECT MIN(i.created_at) FROM inboxes i WHERE i.owner_id = owners.id) WHERE first_inbox_at IS NULL;
UPDATE owners SET first_code_at = (SELECT MIN(a.ts) FROM audit_log a WHERE a.owner_id = owners.id AND a.action = 'GET /v2/inboxes/:id/code' AND a.result = 'ok') WHERE first_code_at IS NULL;
