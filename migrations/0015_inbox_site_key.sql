-- The per-owner, per-site creation cap (src/api/inboxes.ts) counts an owner's inboxes by site_key in a rolling
-- window, deleted and expired ones included. site_key is the registrable domain of `for` (baseDomain in
-- src/lib/domains.ts: login.github.com and github.com are both github.com), or NULL for an any_sender inbox,
-- which counts in a bucket of its own.
-- Backfill: rows from before this migration get their for_domain as is. It is already lower case without
-- www., but a subdomain is not cut down to its site, so for the first window an older login.github.com inbox
-- counts apart from github.com ones.
ALTER TABLE inboxes ADD COLUMN site_key TEXT;
UPDATE inboxes SET site_key = for_domain WHERE any_sender = 0 AND for_domain IS NOT NULL;
CREATE INDEX idx_inboxes_owner_site ON inboxes(owner_id, site_key, created_at);
