-- Phase 2 review: the migration's delta run (scripts/lib/migrate.ts).
-- When the user last changed a copied message in v2 (read or archive marks): the delta run then leaves it
-- as it is, rather than taking v1's marks or dropping it because v1 no longer has it.
ALTER TABLE v1_bodies ADD COLUMN v2_changed_at TEXT;
-- Work table for one run of the import file: 'seen' holds the v1 mail ids of the fresh export, 'drop' the
-- copied messages v1 no longer has. Emptied at the start and the end of every run.
CREATE TABLE v1_delta (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (kind, id)
);
