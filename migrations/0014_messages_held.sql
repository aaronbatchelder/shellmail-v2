-- Mail from the real site that asks to approve a new device or sign-in, grant an app access, or confirm a
-- password or email change is held for the owner: its codes and links are never handed to the agent.
-- held_reason: new_sign_in, sign_in, access_grant or account_change (src/inbound/holds.ts); NULL otherwise,
-- and for every message stored before this migration.
ALTER TABLE messages ADD COLUMN held_reason TEXT;
CREATE INDEX idx_messages_held ON messages(inbox_id) WHERE held_reason IS NOT NULL;
-- The last daily digest of held mail emailed to the owner (src/held-digest.ts). NULL: never sent.
ALTER TABLE owners ADD COLUMN held_digest_at TEXT;
