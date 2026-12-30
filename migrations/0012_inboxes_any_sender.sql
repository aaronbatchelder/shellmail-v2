-- An inbox is bound to the site it is for (`for`) unless the agent opted out with any_sender: then codes from
-- any verified sender count. New inboxes set it explicitly. Inboxes made before `for` was required, and demo
-- inboxes without a site, keep working as before: without `for`, they count as any_sender.
ALTER TABLE inboxes ADD COLUMN any_sender INTEGER NOT NULL DEFAULT 0;
UPDATE inboxes SET any_sender = 1 WHERE for_domain IS NULL;
