-- owners.first_inbox_at and first_code_at only mark that the owner has had an inbox and a code (the first_inbox
-- and first_code counters, src/metrics.ts), so only the day is kept. New marks are written as the start of their
-- UTC day (src/api/inboxes.ts, src/api/code-metrics.ts); this cuts the ones written before to the same.
UPDATE owners SET first_inbox_at = substr(first_inbox_at, 1, 10) || 'T00:00:00.000Z' WHERE first_inbox_at IS NOT NULL;
UPDATE owners SET first_code_at = substr(first_code_at, 1, 10) || 'T00:00:00.000Z' WHERE first_code_at IS NOT NULL;
