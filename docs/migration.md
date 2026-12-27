# Migrating v1 data

The migration turns each v1 address and token into a Full token under an owner keyed by the address's recovery email (spec section 13). It reads a **local copy** of v1's database and writes a SQL file; it never connects to anything. Every step that touches a Cloudflare account is **OWNER-RUN**: an agent never runs it.

Work in a directory outside the repository (for example `~/shellmail-migration`, mode 700). Every file in it holds tokens, token hashes or mail. Delete it when the runbook says so.

## Step 1. Read v1's schema (OWNER-RUN, read-only)

```bash
npx wrangler d1 list                                  # find v1's database name: call it $V1_DB below
npx wrangler d1 execute $V1_DB --remote --command \
  "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name"
```

This returns table definitions only, no rows. Share the output with whoever fills in the mapping (step 4).

## Step 2. Planning counts (OWNER-RUN, read-only, aggregates only)

Replace `<table>` and `<column>` with names from step 1. Each query returns counts or lengths, never a value from a row.

| # | Question | Query |
|---|---|---|
| Q1 | Rows per table | `SELECT COUNT(*) FROM <table>` (each table) |
| Q2 | Live and deleted addresses | `SELECT <deleted_col> IS NULL AS live, COUNT(*) FROM <addresses> GROUP BY 1` |
| Q3 | Plans | `SELECT <plan_col>, COUNT(*) FROM <addresses> GROUP BY 1` |
| Q4 | Owners (distinct recovery emails) | `SELECT COUNT(DISTINCT lower(trim(<recovery_col>))) FROM <addresses>` |
| Q5 | Owners with several addresses | `SELECT COUNT(*) FROM (SELECT 1 FROM <addresses> GROUP BY lower(trim(<recovery_col>)) HAVING COUNT(*) > 1)` |
| Q6 | How tokens are stored | `SELECT length(<token_col>) AS len, substr(<token_col>, 1, 3) AS head, COUNT(*) FROM <addresses> GROUP BY 1, 2` |
| Q7 | Recovery emails that cannot be owners | `SELECT COUNT(*) FROM <addresses> WHERE <recovery_col> NOT LIKE '%_@_%._%'` |
| Q8 | Addresses v2 cannot receive for | `SELECT COUNT(*) FROM <addresses> WHERE lower(<address_col>) GLOB '*[^a-z0-9._@-]*'` |
| Q9 | Mail to copy | `SELECT COUNT(*), MAX(length(<text_col>)), MAX(length(<html_col>)), SUM(length(<text_col>) + length(<html_col>)) FROM <mail> WHERE <received_col> > <7 days ago>` |
| Q10 | Sent in the last day and week | `SELECT SUM(<sent_at> > <1 day ago>), SUM(<sent_at> > <7 days ago>) FROM <sent>` |
| Q11 | Webhooks, and how many are not https | `SELECT COUNT(<webhook_col>), SUM(<webhook_col> NOT LIKE 'https://%') FROM <addresses>` |
| Q12 | Verified recovery emails | `SELECT COUNT(*) FROM <addresses> WHERE <verified_col> IS NOT NULL` |
| Q13 | Active in the last 30 days | `SELECT COUNT(DISTINCT <address_id>) FROM <mail or sent> WHERE <time> > <30 days ago>` |
| Q14 | Names v1 still holds after deletion (14 days) | `SELECT COUNT(*) FROM <held names or deleted addresses> WHERE <held_until> > <now>` |
| Q15 | Recovery emails on a ShellMail domain | `SELECT COUNT(*) FROM <addresses> WHERE lower(<recovery_col>) LIKE '%@shellmail.ai' OR lower(<recovery_col>) LIKE '%.shellmail.ai'` |
| Q16 | Duplicate addresses after lowercasing | `SELECT COUNT(*) FROM (SELECT 1 FROM <addresses> GROUP BY lower(trim(<address_col>)) HAVING COUNT(*) > 1)` |
| Q17 | v1's own paths (for the route inventory) | none: list the paths v1's Worker serves from its route or custom-domain settings in the dashboard (runbook A2) |

Record the answers (numbers only) in the cutover checklist. Q11 decides how much the webhook signature format matters (plan, open decision D1). Q15 counts the migrated owners who keep their token but never get owner-key or recovery mail (v2 refuses to mail its own domains); they are listed in the notice's FAQ. Q16 must be 0 (or each duplicate decided by hand): the migration keeps the first and counts the rest as `address_duplicate`.

## Token storage

Q6 tells how v1 kept tokens:

- `head` is `sm_` for every row: **plaintext**. Set `"token_format": "plaintext"`; the migration stores only their SHA-256. The local copy then holds live credentials: treat it as a password file.
- `len` is 64 for every row: probably **hex SHA-256**. Confirm with the owner's own token, without sending it anywhere:
  ```bash
  printf %s "$MY_SM_TOKEN" | shasum -a 256       # prints <hash>
  npx wrangler d1 execute $V1_DB --remote --command "SELECT COUNT(*) FROM <addresses> WHERE <token_col> = '<hash>'"
  ```
  `1`: set `"token_format": "sha256_hex"`.
- Anything else (another length, mixed shapes, a salt column, bcrypt's `$2`): **stop**. v2 would need a new entry in `HASH_SCHEMES` (`src/policy.ts`) that can find a token by an indexed lookup; a per-row salt cannot. This is a design change for the owner.

## Step 3. Make the local copy (OWNER-RUN, read-only on v1)

```bash
npx wrangler d1 export $V1_DB --remote --output v1-copy.sql
sqlite3 v1-copy.sqlite < v1-copy.sql
chmod 600 v1-copy.sql v1-copy.sqlite
```

## Step 4. Write the mapping

Copy `scripts/v1-mapping.example.json` to the work directory as `v1-mapping.json` and replace each placeholder with v1's names from step 1. Each query must return exactly the columns in `scripts/lib/v1-rows.ts`. `held_names` returns the local parts v1 still holds (Q14). `recovery_verified` must be 1 only where v1 recorded a verified recovery email: it decides whether an address may join a v2 owner who signed up with the same email. The `export_back` templates include `disable_token` and `delete_webhook` (rollback, runbook R4). Check it against the copy:

```bash
sqlite3 v1-copy.sqlite "SELECT COUNT(*) FROM (<the addresses query>)"     # equals Q2's live count
```

## Step 5. Build the import

The CLI refuses real data for any domain but `shellmail.ai` (a non-redacted build for staging fails) and refuses `--redact` for `shellmail.ai`.

Reserved names first, for production only (before anything else, so no one can take a v1 name in v2 meanwhile; runbook A8). Staging never gets real v1 names: its redacted import reserves the keyed stand-in names (`u-…`) it creates, and the CLI refuses `--names-only` for any domain but `shellmail.ai`:

```bash
node --experimental-strip-types --no-warnings ~/shellmail-v2/scripts/migrate-v1.mjs \
  --source v1-copy.sqlite --mapping v1-mapping.json --domain shellmail.ai --names-only --out v2-names.sql
```

Staging (redacted: no address, email, token, subject, body, message id, v1 mail id, sender domain or link host survives, and codes keep only their shape; sizes and grouping do). Every stand-in is an HMAC under a key you make once and keep in the work directory, so the staging delta run gets the same stand-ins and nobody without the key can test a guess against them:

```bash
openssl rand -hex 32 > redact.key && chmod 600 redact.key       # once; reuse for every staging build
MIGRATE_REDACT_KEY=$(cat redact.key) node --experimental-strip-types --no-warnings ~/shellmail-v2/scripts/migrate-v1.mjs \
  --source v1-copy.sqlite --mapping v1-mapping.json --domain v2test.shellmail.ai --out v2-import-staging.sql \
  --redact --reserved-email-domains shellmail.ai --test-address contract-test --test-owner <owner email>
```

Production (at cutover, not redacted):

```bash
node --experimental-strip-types --no-warnings ~/shellmail-v2/scripts/migrate-v1.mjs \
  --source v1-copy.sqlite --mapping v1-mapping.json --domain shellmail.ai --out v2-import.sql \
  --reserved-email-domains <the Worker's RESERVED_EMAIL_DOMAINS> --try-domain <the Worker's TRY_DOMAIN, if set> \
  --test-address contract-prod --test-owner <owner email>
```

The report is counts only. `addresses` (addresses the file has statements for; tokens created are this minus the pre-check's `unverified_joins`) must equal Q2's live count minus `skipped`; every `skipped` reason needs a decision before production (`recovery_email_invalid` and `address_unsupported` addresses are not migrated and their users must be told). `notes` counts addresses that migrate but need attention: `recovery_email_reserved` (Q15) and `recovery_unverified`. The test address token is printed once on stderr; keep it for the contract run only.

Each build also writes `<out>.precheck.sql`: read-only queries, one count each.

## Step 5b. Pre-check (OWNER-RUN, read-only)

```bash
npx wrangler d1 execute <v2 database> --remote [--env staging] --file v2-import.sql.precheck.sql
```

Every count must be 0:

- `address_conflicts_N`: v2 already gave one of the addresses to someone else. The import would fail on it (the inbox insert only ignores its own id, so `UNIQUE(address)` aborts the statement): find out how the name got out (`v1_reserved_names` should have prevented it) and decide by hand.
- `unverified_joins_N`: a v2 owner signed up with a recovery email that v1 never verified. Those addresses are **not** joined (their token is not created); the owner decides per address, after checking with the v2 owner, and adds them by hand or verifies through v1 and re-runs.

Before applying migration 0012 to a database that already has data (staging, production), check that its unique index can be built. Neither Phase 1 nor Stage A (`POST /v2/start`) ever sets `assigned_token`, so this is 0 unless someone wrote it by hand:

```sql
SELECT COUNT(*) FROM (SELECT assigned_token FROM inboxes
  WHERE keep = 1 AND assigned_token IS NOT NULL AND deleted_at IS NULL GROUP BY assigned_token HAVING COUNT(*) > 1);   -- 0, or 0012's idx_inboxes_v1_address fails
```

## Step 6. Apply (OWNER-RUN)

Staging (no `v2-names.sql`: the redacted import holds its own reserved names):

```bash
npx wrangler d1 migrations apply shellmail-v2-staging --remote --env staging    # applies 0010-0011 (Stage A) if missing, then 0012-0013
npx wrangler d1 execute shellmail-v2-staging --remote --env staging --file v2-import-staging.sql
```

Production (runbook A7, A8, C2): migrations, then the names, then at cutover the import:

```bash
npx wrangler d1 migrations apply shellmail-v2 --remote
npx wrangler d1 execute shellmail-v2 --remote --file v2-names.sql
npx wrangler d1 execute shellmail-v2 --remote --file v2-import.sql
```

The file can be applied again: ids are derived from v1's, appended body pieces check the length they extend, and nothing a user deleted or changed in v2 comes back (tombstones in `v1_deletions`, `v2_changed_at` on tokens and webhooks). What v1 changed between runs does come through: a re-run takes v1's newer token hash, plan and webhook unless v2 changed that row, and for copied mail v1's read and archive marks, and drops mail v1 no longer has (deleted or expired there), unless the user marked that message in v2 since (`v1_bodies.v2_changed_at`). Mail is dropped only in the addresses of the run, and not at all when the export has no mail rows (so a broken mail query cannot empty v2). That is what makes the delta run after cutover safe.

**Atomicity.** `wrangler d1 execute --file` may apply a large file in several batches, so a failure can leave part of it applied. Every statement is idempotent: fix the cause and run the same file again. Never edit the file by hand to "skip" a failing statement; a failure is a collision to decide (step 5b).

## Step 7. Check (OWNER-RUN, read-only, counts only)

```sql
SELECT COUNT(*) FROM tokens WHERE v1_plan IS NOT NULL;                         -- = report.addresses minus the pre-check's unverified_joins total (first run; later, recovered tokens add to it)
SELECT COUNT(*) FROM owners WHERE owner_key_hash LIKE 'unset:%';                -- <= report.owners
SELECT COUNT(*) FROM tokens t WHERE t.v1_plan IS NOT NULL AND NOT EXISTS
  (SELECT 1 FROM inboxes i WHERE i.assigned_token = t.id AND i.keep = 1);      -- 0: every token has its address
SELECT COUNT(*) FROM inboxes WHERE origin = 'v1' AND assigned_token IS NULL;   -- 0
SELECT v1_plan, send_quota_daily, COUNT(*) FROM tokens WHERE v1_plan IS NOT NULL GROUP BY 1, 2;   -- matches Q3
SELECT COUNT(*) FROM messages m JOIN inboxes i ON i.id = m.inbox_id WHERE i.origin = 'v1';        -- = report.mail
SELECT COUNT(*) FROM v1_reserved_names;                                        -- = report.reserved_names (>= live + held)
SELECT COUNT(*) FROM owners o WHERE EXISTS (SELECT 1 FROM tokens t WHERE t.owner_id = o.id AND t.v1_plan IS NOT NULL)
  AND o.full_tokens_allowed = 0;                                               -- 0: migrated owners may create Full tokens
SELECT COUNT(*) FROM inboxes i JOIN v1_reserved_names r ON r.local = substr(i.address, 1, instr(i.address, '@') - 1)
  WHERE i.origin = 'v2';                                                       -- 0: no v2 inbox holds a v1 name
```

Run these again after the delta (runbook C7), with the delta report's numbers.
