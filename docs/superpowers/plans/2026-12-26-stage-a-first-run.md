# ShellMail v2 Stage A (no-signup first run) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent's first call gets a session, a one-click approval link for its human, and (when `TRY_DOMAIN` is set) a demo inbox that only ShellMail's own demo sender can write to. Approval happens on a web page, by POST, after a magic link to the human's mailbox. The owner key is shown only on that page, never to the agent.

**Architecture:** `POST /v2/start` creates a `start_sessions` row, an *unclaimed* owner (placeholder email on `.invalid`, an owner key hash nobody holds, fixed settings) and one Sandbox token whose secret is derived from the session secret (`HMAC(session_secret, "agent-token")`), so the server never stores it in plaintext and `poll` can return the same token after approval. With `TRY_DOMAIN` set and the daily demo cap not reached, it also creates one 1 h inbox on `TRY_DOMAIN`. Tokens carry the owner's `tier` into the `Principal`; `authorize` refuses an unclaimed principal on every route whose rule lacks `unclaimed: true` (`403 claim_required`). The `/go/*` pages (Hono handlers that render small HTML) send a magic link through the existing signup gate (reserved domains, HMAC rate keys, `OWNER_MAIL_DAILY_CAP`) and approve or deny on POST only. Approval is a separate code path that never calls `verifyOwner`: a new email converts the unclaimed owner in place; an existing email re-parents the token and inboxes and leaves that owner's key alone. Inbound to a demo inbox accepts only verified mail from the demo sender, at most 3 messages of 64 KB, bodies never stored. A retention step purges expired unclaimed owners and sessions. Funnel events go through `src/metrics.ts`.

**Tech Stack:** TypeScript, Cloudflare Workers, D1, Hono, Turnstile (siteverify behind a stubbable seam), Vitest with `@cloudflare/vitest-plugin`.

**Spec:** `docs/research/2026-12-26-no-signup-inbox-proposal.md` §5.2–5.8, §7 tests 7–19, §9. Gate fixes (§5.1) are already on the base branch `p15/2-ops`.

**Ground rules:**
- Clean rewrite: never open `~/shellmail` (v1).
- Migrations 0010 and 0011 only.
- Stage B (`SANDBOX_MODE=open`, `POST /v2/sandbox`, real-site anonymous inboxes) is not built. The demo inbox is on exactly when `TRY_DOMAIN` is set.
- No `smo_` value in any agent-visible response. GET never changes state.
- One commit per task, TDD, `npm test` and `npm run typecheck` green before each commit. Trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

**Decisions made here (documented in docs/deploy.md):**
- Turnstile: needs both `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET`. With neither and `MAILER_MODE=memory` (tests, local dev) the page works without a widget. Otherwise the page says sign-in by link is unavailable and its POST fails closed (`503`); `POST /v2/start` still works and `POST /v2/owners` remains the signup path.
- Funnel counts go to Analytics Engine through `track()` (one `start_funnel` event, closed `step` list), not to a D1 `funnel_daily` table: Phase 1.5 made Analytics Engine the counter store after the proposal was written.
- The magic link reuses `owner_codes` (`purpose = 'link'`) with a new `session_id` column; `verifyOwner` is narrowed to the `signup` and `recover` purposes so code guesses can't spend or delete a link.
- The requester's country (`request.cf.country`, two letters) is kept on the session for its 72 h life so the approval page can show it.

---

## File structure

```
migrations/0010_start_sessions.sql  NEW  owners.tier/unclaimed_expires_at/origin_client, start_sessions
migrations/0011_owner_code_links.sql NEW  owner_codes.session_id, index on code_hash
src/env.ts                          MOD  TRY_DOMAIN, START_DEMO_DAILY_CAP, TURNSTILE_SITE_KEY, TURNSTILE_SECRET, DEMO_FROM
src/policy.ts                       MOD  tier on agent Principal; RouteRule.unclaimed; claim_required; new routes
src/api/app.ts                      MOD  claim_required next_step names the session's verify_url
src/start.ts                        NEW  session secrets, user codes, derived token, demo settings, demo sender
src/api/start.ts                    NEW  POST /v2/start, POST /v2/start/poll, POST /v2/demo/send
src/api/go.ts                       NEW  GET/POST /go/:code, GET/POST /go/link/:token, approve and deny
src/web/pages.ts                    NEW  minimal HTML layout, escaping, security headers
src/turnstile.ts                    NEW  mode (on/dev/unavailable) and a stubbable verify()
src/api/owners.ts                   MOD  export normEmail, rateLimitCodes, takeMailBudget; TRY_DOMAIN reserved; verify purpose filter
src/mailer.ts                       MOD  optional `from`
src/api/router.ts                   MOD  register the new routes
src/api/code-metrics.ts             MOD  unclaimed: demo_code_returned instead of first_code
src/inbound/handler.ts              MOD  demo inbox rules
src/metrics.ts                      MOD  start_funnel event; email_received outcome rejected_sender; retention values
src/retention.ts                    MOD  "unclaimed" step
src/sentry.ts                       MOD  scrub sms_ secrets and ses_ ids; "unclaimed" step
vitest.config.ts                    MOD  TRY_DOMAIN for tests
test/start-helpers.ts               NEW  start(), form posts, link from the outbox
test/start.test.ts                  NEW  tests 7, 12, 19, TRY_DOMAIN unset
test/go.test.ts                     NEW  tests 8–10, 13, 14, gate on the approval path
test/demo.test.ts                   NEW  tests 2b, 16, demo send
test/unclaimed.test.ts              NEW  tests 11, 15 (claim_required meta-test), 17, 18
test/policy-matrix.test.ts          MOD  unclaimed credential column, new routes
test/policy.test.ts, test/retention.test.ts, test/sentry.test.ts, test/metrics*.test.ts  MOD
README.md, docs/deploy.md, wrangler.jsonc, docs/superpowers/specs/2026-12-25-shellmail-v2-design.md  MOD
```

---

### Task 1: Schema and the unclaimed tier in policy

**Files:** migrations 0010, 0011; `src/env.ts`; `src/policy.ts`; `test/policy.test.ts`; `test/unclaimed.test.ts`.

- [ ] Failing tests: `authenticate` returns `tier` for agent tokens (`verified` for normal owners, `unclaimed` for an owner row with `tier='unclaimed'`); `authorize` returns `claim_required` for an unclaimed principal on a rule without `unclaimed: true`, allows it with the flag, and denies an unknown tier everywhere; every rule that sets `unclaimed` is exactly the Stage A list.
- [ ] Migrations: 0010 adds the owners columns, `idx_owners_unclaimed`, `start_sessions` (plus `token_hash`, `country`, `demo_sent_at`, `decision_id` columns) with expiry and token indexes; 0011 adds `owner_codes.session_id` and `idx_owner_codes_hash`.
- [ ] `authenticate` joins `owners` in the existing token lookup (no extra statement). `authorize` deny-by-default on tier.
- [ ] `npm test`, `npm run typecheck`, commit.

### Task 2: POST /v2/start and POST /v2/start/poll

**Files:** `src/start.ts`, `src/api/start.ts`, `src/api/router.ts`, `src/policy.ts`, `src/metrics.ts`, `vitest.config.ts`, `test/start.test.ts`, `test/start-helpers.ts`, `test/policy-matrix.test.ts`.

- [ ] Failing tests: start returns a session with an RFC 8628 user code, verify_url on the request origin, a demo inbox on `TRY_DOMAIN` with a 1 h expiry and the derived agent token; `TRY_DOMAIN` unset gives `demo: null` and still a session; `demo: false` gives none; an `email` on a reserved domain is `400 invalid_email`; start sends no mail; poll is `pending`, then `410 session_expired` past 72 h; an unknown secret is `410`; poll's 121st call in a minute is `429`; limits (4th per narrow bucket in an hour, 31st per wide bucket in a day) and the demo cap (session still issued with `demo: null`); no `smo_` in either response; `start_funnel` points.
- [ ] Implement; matrix rows for the two routes.
- [ ] Green, commit.

### Task 3: The /go/:code page, Turnstile and the magic link

**Files:** `src/turnstile.ts`, `src/web/pages.ts`, `src/api/go.ts`, `src/api/owners.ts`, `src/mailer.ts`, `src/policy.ts`, `src/api/router.ts`, `test/go.test.ts`, `test/policy-matrix.test.ts`.

- [ ] Failing tests: GET shows the code, client, prefilled email and the widget when Turnstile is on; unknown or expired code is a 404 page; POST with a failing Turnstile token sends nothing, with a passing one sends exactly one link mail and stores a `link` row; dev mode needs no token; unavailable mode fails closed with no mail; reserved emails are refused; the email and IP code limits and `OWNER_MAIL_DAILY_CAP` apply (`mailer_busy`); the 11th attempt on one user code in a day is refused; HTML carries CSP, `no-store`, `no-referrer`, and only the Turnstile script.
- [ ] `verifyOwner` only reads and deletes `signup`/`recover` rows (test: a link row survives a wrong code and a successful verify of the same email).
- [ ] Green, commit.

### Task 4: Approve and deny on /go/link/:token

**Files:** `src/api/go.ts`, `src/policy.ts`, `src/api/router.ts`, `test/go.test.ts`, `test/policy-matrix.test.ts`.

- [ ] Failing tests: GET shows the confirmation and changes nothing (poll stays pending); POST approve with a new email makes the owner verified, shows the owner key once (absent on reload), poll returns the same token as the demo; POST approve with an existing owner's email re-parents the token and demo inbox, keeps `owner_key_hash`, shows no key; the existing owner's 50-token cap and 20-an-hour mint limit refuse the approval; deny revokes the token (`401`) and expires the unclaimed owner; a link is single-use and counts attempts; `owner_signup` and `start_funnel` points; no `smo_` in poll.
- [ ] Green, commit.

### Task 5: Demo send and demo inbound rules

**Files:** `src/api/start.ts`, `src/inbound/handler.ts`, `src/api/code-metrics.ts`, `src/metrics.ts`, `src/policy.ts`, `src/api/router.ts`, `test/demo.test.ts`, `test/policy-matrix.test.ts`.

- [ ] Failing tests (§7 test 16 and 2b): `POST /v2/demo/send` mails a code from the demo sender to the demo inbox once per session and spends the owner-mail budget; delivered verified from the demo sender it is stored and `wait_for_code` returns it; forged, other verified senders and `noreply@DOMAIN` are rejected with `setReject`; 65 KB rejected; the 4th message rejected; R2 holds no objects; a verified owner without a demo session gets `404`; `demo_code_returned` replaces `first_code` for unclaimed tokens.
- [ ] Green, commit.

### Task 6: Policy matrix over {verified, unclaimed}, Sentry templates

**Files:** `test/policy-matrix.test.ts`, `test/unclaimed.test.ts`, `src/sentry.ts`, `test/sentry.test.ts`.

- [ ] Failing tests: matrix gains an "unclaimed agent token" credential for every route; `POST /v2/inboxes` with it is `403 claim_required` with the verify_url in `next_step`; a route registered without `unclaimed` refuses unclaimed tokens (meta-test through `createApp`/`register`); `scrubText` removes `sms_` secrets and `ses_` ids; `/go/<code>` and `/go/link/<token>` template to `:param`.
- [ ] Green, commit.

### Task 7: Retention of unclaimed owners and sessions

**Files:** `src/retention.ts`, `src/sentry.ts`, `src/metrics.ts`, `test/unclaimed.test.ts`, `test/retention.test.ts`, `test/metrics-retention.test.ts`.

- [ ] Failing tests (§7 tests 11 and 18): 72 h after creation the unclaimed owner, token, inboxes, messages, audit rows, link rows and session are gone; a verified owner created at the same time and an approved session's owner are untouched; a denied session's owner goes on the next run; still-pending sessions count `expired_unapproved` once; the summary reports `unclaimed_purged` and `sessions_deleted`.
- [ ] Green, commit.

### Task 8: Docs and config

**Files:** `README.md`, `docs/deploy.md`, `wrangler.jsonc`, `docs/superpowers/specs/2026-12-25-shellmail-v2-design.md`, `scripts/metrics-summary.mjs` (funnel lines, if its test harness allows it cheaply).

- [ ] README API section for the device flow and demo; privacy note.
- [ ] deploy.md: migrations 0010/0011, `TRY_DOMAIN`, `START_DEMO_DAILY_CAP`, `TURNSTILE_*`, `DEMO_FROM`, Turnstile decision, limits.
- [ ] Spec amendments from proposal §9 (§4, §7, §9, §10, §15, §16 events).
- [ ] `npm test`, `npm run typecheck`, `wrangler deploy --dry-run`, commit.
