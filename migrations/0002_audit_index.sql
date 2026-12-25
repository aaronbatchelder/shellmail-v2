-- Owner audit reads sort by id; index it to avoid a sort on every read.
CREATE INDEX idx_audit_owner_id ON audit_log(owner_id, id);
