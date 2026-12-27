# Cutover runbook: shellmail.ai from v1 to v2

Every step here is **OWNER-RUN**: done by hand by the owner, never by an agent or a deploy. Code never changes shellmail.ai's routing (`test/deploy-config.test.ts` fails if a route is added to `wrangler.jsonc`). The zone's Email Routing catch-all stays on v1 until step C6. Any write to v1 production (freeze, rollback export) is in this file only, with a Time Travel bookmark taken first.

Times are UTC. Write each one down as you go: `FREEZE_AT` and `CUTOVER_AT` are needed later.

## A. Before (T-7 days or more)

- [ ] A1. Staging rehearsal passed (plan Task 22): migration report reviewed, pre-check all 0, contract runner all PASS with `--allow-send --send-to <an outside mailbox you read> --receive-manual --allow-destroy` (v2 refuses mail to its own domains, so the test address no longer mails itself: you send the two emails the runner asks for), the published v1 clients (B5) work against staging, `docs/staging-report-phase2.md` committed.
- [ ] A2. **Inventory v1's surface** (dashboard, read-only). How is v1 attached to shellmail.ai: Workers route(s) ___, a Workers custom domain ___, or Pages ___? List every path v1 serves under `/api/*` (from v1's published docs plus anything the dashboard's route list or analytics show): ___. Any `/api/*` path not in docs/v1-contract.md would go to v2 and 404 there: decide each one (serve it, or keep a route to v1) before C6. **Email Routing rules**: list every per-address rule on shellmail.ai (Email Routing, Routing rules) besides the catch-all: ___. A per-address rule wins over the catch-all, so each one still sends its address to v1 after C6 unless it is moved to `shellmail-v2` (or deleted) at C6 too.
- [ ] A3. **Routing plan written down** (filled in from A2), exact patterns, for both `shellmail.ai` and `www.shellmail.ai`:
  - to v2: `shellmail.ai/api/*`, `shellmail.ai/v2/*`, `shellmail.ai/health`, `shellmail.ai/internal/*`, and the same four on `www.shellmail.ai` if www serves v1's API today (otherwise www is left alone);
  - stays on v1: everything else (homepage, `llms.txt`, `openapi.json`, `/.well-known/*`) until decision D9;
  - if v1 is a **custom domain** (not a route), a more specific route does not override it: v1 must first become a route (`shellmail.ai/*` to v1) in a separate, tested change, or the v2 paths cannot be split off. Decide before going on.
- [ ] A4. Open decisions in the Phase 2 plan answered (at least D1, D2, D5, D9, D13).
- [ ] A5. Planning counts (docs/migration.md, step 2) recorded here: addresses ___ live, owners ___, plans ___, webhooks ___ (non-https ___), mail last 7 days ___, active last 30 days ___, held names ___, recovery emails on our domains ___, duplicates ___ (must be 0).
- [ ] A6. Every `skipped` reason and `notes` count in the staging report has a decision; affected users are listed (privately, not in the repo) to be written to individually.
- [ ] A7. Production resources exist: D1 `shellmail-v2` (id in `wrangler.jsonc`), R2 `shellmail-v2-mail`; `npx wrangler d1 migrations apply shellmail-v2 --remote` done (through 0014; 0010-0011 are Stage A's).
- [ ] A8. **Reserved names loaded in production** now, before anyone can choose a v1 name in v2: build `v2-names.sql` (docs/migration.md, step 5) and `npx wrangler d1 execute shellmail-v2 --remote --file v2-names.sql`. Rebuild and re-apply it at C1 and C7 (held names change).
- [ ] A9. **Resend**: v2 sends with the **same Resend account** (and the same verified `shellmail.ai` sending domain) that v1 uses, so DKIM, reputation and suppression lists carry over. Secrets on the production Worker: `npx wrangler secret put RESEND_API_KEY`, `npx wrangler secret put RESEND_WEBHOOK_SECRET`. A Resend webhook to `https://shellmail.ai/internal/resend/events` for `email.bounced` and `email.complained`; its signing secret is `RESEND_WEBHOOK_SECRET`. v1's own Resend webhook stays until section E.
- [ ] A10. **Send capacity** (docs/deploy.md, "Phase 2"): Resend plan's daily allowance ___; `OWNER_MAIL_DAILY_CAP` ___; `SEND_GLOBAL_DAILY_CAP` set to at most the allowance minus `OWNER_MAIL_DAILY_CAP` = ___; `SEND_OWNER_DAILY_CAP` ___. `FULL_TOKEN_POLICY` = `operator` (default) unless D13 says otherwise.
- [ ] A11. `npx wrangler deploy --dry-run` clean on the release commit; `npm test`, `npm run test:scripts` and `npm run typecheck` pass.
- [ ] A12. The user notice (`docs/notices/2026-12-v2-cutover.md`) sent to **every** migrated address's recovery email (not only active ones), individually, with the date filled in. Addresses whose recovery email is on a ShellMail domain cannot be mailed: list them for the homepage notice (D9).
- [ ] A13. Back up v1: `npx wrangler d1 time-travel info $V1_DB` and record the bookmark: ___.

## B. Deploy v2 production (T-1 day)

- [ ] B1. `npx wrangler deploy` (production). No routes: it serves only its workers.dev URL.
- [ ] B2. `curl https://shellmail-v2.<account>.workers.dev/health` → `{"ok":true,"service":"shellmail","status":"ok","domain":"shellmail.ai"}`.
- [ ] B3. Sentry and metrics (docs/monitoring-setup.md) receive events from production: one `GET /health` and one refused token show in the dashboards.
- [ ] B3b. Stage A on production: if `TRY_DOMAIN` is set, it is its own zone (never `shellmail.ai` or a subdomain), and `/go` has its Turnstile keys (docs/deploy.md, "No-signup first run"). An unclaimed token from `POST /v2/start` must get `403` on `GET /api/mail` (check once with curl).
- [ ] B4. Staging uses a **second domain** (`v2test.shellmail.ai` or another zone), never `shellmail.ai`: staging's `DOMAIN`, Email Routing and Resend sending domain are that domain's.
- [ ] B5. **Published v1 clients against staging** (black box: run from npm, never read). Use the staging test token from the redacted build, in a scratch directory with no `~/.shellmail` config, and record each line PASS, FAIL or SKIP (with why):
  ```bash
  export SHELLMAIL_API_URL=https://<staging host> SHELLMAIL_TOKEN=<staging test token>
  npx -y shellmail@1 status
  npx -y shellmail@1 inbox && npx -y shellmail@1 inbox -u
  npx -y shellmail@1 otp -w 30                       # mail the test address from a DKIM-signing account meanwhile
  npx -y shellmail@1 read <id> && npx -y shellmail@1 search --otp
  npx -y shellmail@1 send <test address> -s "b5" -b "b5" && npx -y shellmail@1 sent
  npx -y shellmail@1 reply <id> -b "b5 reply"
  npx -y shellmail@1 webhook -s https://hooks.example.com/b5
  ```
  `shellmail-mcp@1`: start it with the same two env vars under an MCP inspector (`npx -y @modelcontextprotocol/inspector npx -y shellmail-mcp@1`) and call `shellmail_inbox`, `shellmail_otp`, `shellmail_read`, `shellmail_send`, `shellmail_search`, `shellmail_sent`, `shellmail_threads`, `shellmail_thread`, `shellmail_mark_read`, `shellmail_delete` (confirm: true).
  `@shellmail/sdk@1` (README API, `baseUrl` option), in a scratch `npm i @shellmail/sdk@1`:
  ```bash
  node --input-type=module -e '
    import { ShellMail } from "@shellmail/sdk";
    const m = new ShellMail({ token: process.env.SHELLMAIL_TOKEN, baseUrl: process.env.SHELLMAIL_API_URL });
    console.log((await m.inbox({ limit: 5 })).unread_count);
    console.log((await m.getOtp({ timeout: 30 })).found);
    console.log((await m.search({ q: "b5", limit: 20 })).count);'
  ```
  Any FAIL blocks cutover: fix v2 (and add the case to `test/v1-contract/contract.ts`), never the client.

## C. Cutover (T0, a quiet hour)

- [ ] C0. **Freeze v1 account writes.** Add routes to `shellmail-v2` for v1's account-changing paths first: `shellmail.ai/api/recover`, `shellmail.ai/api/addresses*`, `shellmail.ai/api/webhook`, `shellmail.ai/api/auth/verify-recovery/*` (and the www forms per A3). Until C2 they answer from v2, where nothing is migrated yet: recover answers its usual 200 and sends nothing, signup is 410, webhook calls 401. Record `FREEZE_AT` = ___. From here no v1 token, plan or webhook can change in v1, so the export at C1 is final for them; only mail keeps arriving at v1 until C6.
- [ ] C1. Export v1 and build the import (docs/migration.md, steps 3 and 5, production form), and `v2-names.sql` again. Report: addresses ___, owners ___, mail ___, skipped ___, notes ___.
- [ ] C2. Pre-check (docs/migration.md, step 5b): every count 0. Then `npx wrangler d1 execute shellmail-v2 --remote --file v2-names.sql` and `... --file v2-import.sql`. A failure is a collision or a partial batch: see "Atomicity" in docs/migration.md. Fix, re-run the same file.
- [ ] C3. Checks (docs/migration.md, step 7): all as expected.
- [ ] C4. Contract, read-only part, on workers.dev with the test token (no `--allow-send`: mail does not reach v2 yet):
  `SHELLMAIL_TOKEN=<test token> node --experimental-strip-types --no-warnings scripts/v1-contract.mjs --base https://shellmail-v2.<account>.workers.dev --address contract-prod@shellmail.ai` → all PASS or SKIP.
- [ ] C5. Record `CUTOVER_AT` = ___ (UTC, to the second).
- [ ] C6. Switch, in the dashboard, exactly the A3 plan:
  - Email Routing catch-all → Worker `shellmail-v2`, and every per-address rule from A2 (moved or deleted, as decided there).
  - Workers routes to `shellmail-v2`: `shellmail.ai/api/*`, `shellmail.ai/v2/*`, `shellmail.ai/health`, `shellmail.ai/internal/*` (+ www per A3). The more specific routes win over v1's `shellmail.ai/*`.
- [ ] C7. Delta: rebuild `v2-names.sql` and the import from a fresh export (C1) **without `--test-address`** (a new build would mint a new test token and replace the one C4 used; leaving it out keeps `contract-prod` and its token as they are), pre-check (C2), apply both. It adds mail that reached v1 before C6, refreshes any v1 row v2 has not changed (read and archive marks of copied mail included), and drops copied mail v1 no longer has unless the user marked it in v2. **Re-run the step 7 checks** with the delta report's numbers.
- [ ] C8. Full contract on shellmail.ai, with the C1 test token (unchanged by C7): same command with `--base https://shellmail.ai --allow-send --send-to <an outside mailbox you read> --receive-manual --allow-destroy` → all PASS (send the two emails it asks for from that mailbox). (Deletes the `contract-prod` address at the end; then forget the test token: it is revoked with the address.)
- [ ] C9. Real check with the owner's own v1 token: `npx shellmail@1 inbox`, `npx shellmail@1 otp -w 30` while signing up somewhere, `npx shellmail@1 send` to yourself.
- [ ] C10. Canary in `v1` mode (canary/wrangler.jsonc, `CANARY_MODE=v1`, a Full `sm_` token of an owner-run address and its `V1_ADDRESS`): one run passes, meaning a verified sender's code arrives through `GET /api/mail/otp` on shellmail.ai. Keep it running through section D.
- [ ] C11. `npx wrangler tail shellmail-v2` for 15 minutes: no `email_store_failed`, no `unhandled error`. Logs carry ids and status codes only.

## D. The rollback window (T0 to T+7 days)

Watch daily (metrics are counts by closed labels only; Sentry events carry no content):

| Signal | Where | Roll back or act when |
|---|---|---|
| Refused `sm_` tokens | metric `token_auth_failed`, `prefix = sm` | a jump after C6: migrated tokens are not found (hash format, missed rows) |
| Send outcomes | metric `v1_send` by `result` | `failed` above a few percent; `global_cap` or `owner_cap` at all (raise caps or check abuse) |
| Bounces and complaints | metric `provider_event` by `type`, `suspended` | hard bounce rate over 4% of `v1_send` `sent`, or any complaint spike |
| Webhooks | metric `v1_webhook` by `result` | `http_error` or `network_error` share rising; `redirect` > 0 means users need to update URLs |
| Unknown-address rejects | metric `email_received`, outcome `rejected_unknown_address` | above v1's normal level: addresses were missed by the migration |
| Recover | metric `v1_recover` by `result` | `reserved_email` > 0: those owners need a hand-off |
| Errors | Sentry, `wrangler tail` | any `email_store_failed`, `mail_send_failed` bursts, unhandled errors |
| Canary v1 mode | heartbeat | any missed beat |

Kill switch: if sending is abused or Resend is in trouble, `npx wrangler secret put SEND_DISABLED` with value `on` (sends get `503 sending_disabled`; owner mail still flows under its own cap). Remove it to resume.

Roll back if inbound mail fails, migrated tokens are refused, or the contract fails and cannot be fixed forward the same day.

### Rollback (lossy, spec section 13)

The order matters: v2 stops changing first, then the export is built and applied to v1, and only then does traffic move. Switching first would let v1 accept tokens v2 had revoked, and serve addresses v2 had deleted, until the export is applied.

1. [ ] R1. **Stop v2 writes**: `npx wrangler secret put SEND_DISABLED` (`on`) and `npx wrangler secret put WRITES_FROZEN` (`on`). Every write on `/api/*` and `/v2/*` now answers `503 writes_frozen` (sends `503 sending_disabled`); reads and inbound mail go on. Check: `curl -X POST https://shellmail.ai/api/recover` → 503. Record `ROLLBACK_AT` = ___.
2. [ ] R2. Copy v2's data (read-only on v2): `npx wrangler d1 export shellmail-v2 --remote --output v2-copy.sql && sqlite3 v2-copy.sqlite < v2-copy.sql`.
3. [ ] R3. `node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> --print-fetch r2-objects > fetch.sh`; read `fetch.sh`, then `sh fetch.sh`.
4. [ ] R4. `node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> --raw-dir r2-objects --mapping v1-mapping.json --out export-back.sql`. Review the report: tokens disabled ___, mail ___, sent ___, deletions ___, tokens reissued in v2 ___, v2-only owners ___ and inboxes ___ (these cannot go back). `export-back.sql.must-recover` (mode 0600) lists the addresses whose v1 token the SQL **disables**, because v2 had revoked, replaced, lowered or suspended it: without this, v1 would accept those tokens again. Deletions are every tombstone v2 recorded, whatever its time.
5. [ ] R5. This is a write to v1 production, made **while v1 still gets no traffic**. Before it: `npx wrangler d1 time-travel info $V1_DB`, record the bookmark ___. Then `npx wrangler d1 execute $V1_DB --remote --file export-back.sql`: the `disable_token` and delete statements land before any v1 token can be used again. Same atomicity rule as the import: every statement is idempotent, fix and re-run.
6. [ ] R6. **Now switch back** (dashboard): Email Routing catch-all → v1's Worker; delete every route C0 and C6 added. v1 now runs with its data as of `FREEZE_AT` (accounts) and `CUTOVER_AT` (mail), plus the export.
7. [ ] R7. Mail that reached v2 between R2 and R6: repeat R2–R5 once with `--since <the R2 time>` for the mail (the `mail_insert` template must be idempotent, for example `INSERT OR IGNORE`); deletions and disables apply again harmlessly.
8. [ ] R8. Stop v2 serving: leave it idle with both switches on, or `npx wrangler delete shellmail-v2` after R2 is safely copied. Decide whether to purge v2's data (D11): `v2-copy.*` and the production D1/R2 hold every migrated user's mail since cutover.
9. [ ] R9. Tell every migrated user what was lost: a token that in v2 was recovered, revoked, lowered to Sandbox, suspended from sending, or changed at all by its owner (label or daily limit included), or whose row is gone, is **disabled** in v1 (the must-recover list: recover again in v1); webhook changes made in v2 (v1 keeps the webhook it had at `FREEZE_AT`; a webhook deleted in v2 is deleted in v1); read and archive marks made in v2; anything created with v2 (owner keys, Sandbox tokens and inboxes). Mail each address on the must-recover list individually.

## E. After the window (T+7 days, no rollback)

- [ ] Remove v1's Resend webhook and disable v1's Worker (keep its code; it is the published v1).
- [ ] v1's database still holds every user's mail and tokens as of cutover. Delete it, or keep an encrypted export for ___ days and then delete it (decision D11).
- [ ] `v1_reserved_names` stays (D10): the names are never handed out.
- [ ] Delete the work directory: `v1-copy.*`, `v2-import*.sql*`, `v2-names.sql`, `v2-copy.*`, `r2-objects/`, `export-back.sql*`, `v1-mapping.json`, `redact.key`.
- [ ] Publishing client packages 2.0.0 (spec section 13.5) may now go ahead; it is phase 4.
