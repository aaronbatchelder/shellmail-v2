-- Which owner made an inbox is kept for OWNER_LINK_RETENTION_DAYS (default 90) after the inbox ends, for abuse
-- reports, then cut (src/retention.ts). The row stays, so its address is never handed out again, but
-- inboxes.owner_id is NOT NULL and SQLite can't drop that in place: a cut inbox points at this one owner instead.
-- It belongs to nobody. Its tier is neither 'verified' nor 'unclaimed', so authenticate() and authorize()
-- (src/policy.ts), the held-mail digest and unclaimed retention all pass it by. Its email is on .invalid, which
-- POST /v2/owners and the sign-in link refuse, and its owner key hash is not a sha256 hex digest, so no key
-- hashes to it. The triggers below keep it that way: it never gets a token, a session or a new inbox, its id,
-- email, key and tier never change, it is never deleted, and a cut inbox is never handed back to an owner.
INSERT OR IGNORE INTO owners (id, email, owner_key_hash, tier, created_at)
  VALUES ('own_detached', 'detached@detached.invalid', 'detached:no-key', 'detached', '2026-12-29T00:00:00.000Z');

CREATE TRIGGER owners_detached_fixed_update BEFORE UPDATE OF id, email, email_verified_at, owner_key_hash, tier ON owners
WHEN NEW.id = 'own_detached' AND OLD.id IS NOT 'own_detached'
  OR OLD.id = 'own_detached' AND (NEW.id IS NOT OLD.id OR NEW.email IS NOT OLD.email OR NEW.email_verified_at IS NOT OLD.email_verified_at
    OR NEW.owner_key_hash IS NOT OLD.owner_key_hash OR NEW.tier IS NOT OLD.tier)
BEGIN
  SELECT RAISE(ABORT, 'own_detached cannot be changed');
END;
CREATE TRIGGER owners_detached_fixed_delete BEFORE DELETE ON owners
WHEN OLD.id = 'own_detached'
BEGIN
  SELECT RAISE(ABORT, 'own_detached cannot be changed');
END;
CREATE TRIGGER tokens_never_detached_insert BEFORE INSERT ON tokens
WHEN NEW.owner_id = 'own_detached'
BEGIN
  SELECT RAISE(ABORT, 'own_detached has no tokens');
END;
CREATE TRIGGER tokens_never_detached_update BEFORE UPDATE OF owner_id ON tokens
WHEN NEW.owner_id = 'own_detached'
BEGIN
  SELECT RAISE(ABORT, 'own_detached has no tokens');
END;
CREATE TRIGGER start_sessions_never_detached_insert BEFORE INSERT ON start_sessions
WHEN NEW.owner_id = 'own_detached'
BEGIN
  SELECT RAISE(ABORT, 'own_detached has no sessions');
END;
CREATE TRIGGER start_sessions_never_detached_update BEFORE UPDATE OF owner_id ON start_sessions
WHEN NEW.owner_id = 'own_detached'
BEGIN
  SELECT RAISE(ABORT, 'own_detached has no sessions');
END;
CREATE TRIGGER inboxes_never_created_detached BEFORE INSERT ON inboxes
WHEN NEW.owner_id = 'own_detached'
BEGIN
  SELECT RAISE(ABORT, 'own_detached has no new inboxes');
END;
-- Only an inbox that has ended can be cut, and a cut one is never given back to an owner.
CREATE TRIGGER inboxes_detach_one_way BEFORE UPDATE OF owner_id ON inboxes
WHEN (OLD.owner_id = 'own_detached' AND NEW.owner_id IS NOT 'own_detached')
  OR (NEW.owner_id = 'own_detached' AND OLD.owner_id IS NOT 'own_detached'
      AND (COALESCE(NEW.expires_at, NEW.deleted_at) IS NULL OR COALESCE(NEW.expires_at, NEW.deleted_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))
BEGIN
  SELECT RAISE(ABORT, 'a detached inbox stays detached, and only ended inboxes are detached');
END;

-- The inboxes still linked to an owner, by when they ended. An inbox ends when it expires or is deleted;
-- deleting sets expires_at first (src/purge.ts), so COALESCE(expires_at, deleted_at) is that time. Kept inboxes
-- (no expiry) have no end and never match. Cut inboxes leave it, so the cleanup query stays small as they pile up forever.
CREATE INDEX idx_inboxes_link_due ON inboxes(COALESCE(expires_at, deleted_at)) WHERE owner_id <> 'own_detached';

-- Audit rows by target, so cutting an inbox blanks its owner's audit rows that name it by seeking them (src/retention.ts)
-- instead of reading the owner's whole audit history. Blanked rows leave it.
CREATE INDEX idx_audit_target ON audit_log(target) WHERE target IS NOT NULL;
