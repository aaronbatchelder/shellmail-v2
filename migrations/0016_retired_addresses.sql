-- An inbox address is never handed out twice. inboxes.address is UNIQUE and deleted inboxes keep their row,
-- but retention removes the rows of unclaimed owners outright (src/retention.ts). Their addresses stay here,
-- and no inbox may be inserted with one. Only the address is kept: no owner, no time, nothing of its mail.
CREATE TABLE retired_addresses (
  address TEXT PRIMARY KEY
);
CREATE TRIGGER inboxes_retire_address BEFORE DELETE ON inboxes
BEGIN
  INSERT OR IGNORE INTO retired_addresses (address) VALUES (OLD.address);
END;
-- The same message as the UNIQUE constraint, so callers that draw again on a taken address need no change.
CREATE TRIGGER inboxes_refuse_retired_address BEFORE INSERT ON inboxes
WHEN EXISTS (SELECT 1 FROM retired_addresses WHERE address = NEW.address)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: inboxes.address');
END;
