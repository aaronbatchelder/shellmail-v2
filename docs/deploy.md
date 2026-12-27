# Deploy notes

- Apply D1 migrations 0007 and 0008 before deploying the Worker: it reads and writes `messages.sender_site` and `purge_queue`.
- Messages stored before 0007 have no `sender_site`, so an inbox with an anchor (`for`, or `from_domain`) withholds them.
- Apply migrations 0010 and 0011 before deploying Stage A (the no-signup first run): the Worker reads `owners.tier` on every agent request and writes `start_sessions` and `owner_codes.session_id`.

## Owner signup gate

- Owner emails on `DOMAIN` or any subdomain of it, and on the `.invalid`, `.test`, `.example`, `.localhost`, `.local`, `.onion`, `.internal` and `.arpa` TLDs, are refused (`400 invalid_email`). Optional var `RESERVED_EMAIL_DOMAINS` (comma list) refuses more domains and their subdomains; add `TRY_DOMAIN` there when it exists, and any other domain that serves ShellMail inboxes (staging's `DOMAIN` is `v2test.shellmail.ai`, so staging lists `shellmail.ai` here). Only plain ASCII addresses are accepted (no Unicode, comments, quotes, `%` or address literals).
- An existing owner whose email is on a refused domain can no longer recover or verify: recover answers `400 invalid_email`. Staging owners created with `@shellmail.ai` addresses (refused there through `RESERVED_EMAIL_DOMAINS`) are locked out and must be recreated with a real address..
- Code and verify rate limits count the requester's network, never the raw IP: `rate_events` keys are `HMAC-SHA256(RATE_KEY_SECRET, prefix)` for the /32 (IPv4) or /64 (IPv6), and for the wider /24 or /48. Limits per hour: code requests 20 per narrow bucket and 80 per wide one; verify calls 30 and 120 (wide is 4x narrow, so a small office or carrier NAT is not blocked by one user, while one /48 cannot fan out into thousands of fresh /64 buckets).
- **Hosted deployments must set `RATE_KEY_SECRET`** (`wrangler secret put RATE_KEY_SECRET`, and with `--env staging`). With the Resend mailer and no secret, signup, recover and verify fail closed with `503 rate_limit_unavailable` and log `rate_key_secret_missing`. Only `MAILER_MODE=memory` (tests, local dev) falls back to a fixed, public dev key, logging `rate_key_secret_unset` once. Rotate it monthly; a rotation simply starts every bucket fresh.
- Per-email code limits (5 an hour, 10 a day) are keyed by `HMAC-SHA256(RATE_KEY_SECRET, "email:" + identity)` too, so `rate_events` holds no address.
- Rows written before this change hold raw IPs and emails (`code-ip:<ip>`, `verify-ip:<ip>`, `code:<email>`, `code-day:<email>`); retention deletes them within 25 hours of the deploy.
- Owner code mail has a global budget: optional var `OWNER_MAIL_DAILY_CAP` (default 80, leaving headroom under Resend Free's 100 a day) caps code emails across all owners in any rolling 24 hours. At the cap, signup and recover answer `503 mailer_busy` with `retry_after_hours` and "Try again in N hours.". On Resend Pro, raise it (for example to 1500). A slot is spent just before each send, so a send that then fails still counts. Recover spends one whether or not the account exists, so the budget left over does not reveal accounts.
- `POST /v2/tokens` is limited per owner: 20 an hour (`429 rate_limited`) and at most 50 live (unrevoked) tokens (`429 too_many_tokens`). Owners already over 50 keep their tokens but cannot mint more until they revoke some.

## No-signup first run (Stage A)

`POST /v2/start`, `POST /v2/start/poll`, the `/go/*` approval pages and `POST /v2/demo/send` (spec section 4; proposal `docs/research/2026-12-26-no-signup-inbox-proposal.md`). Stage B (anonymous inboxes for real sites, `SANDBOX_MODE=open`) is not built.

Settings (all optional):

| Var | Default | What it does |
|---|---|---|
| `TRY_DOMAIN` | unset | The registrable domain for demo inboxes. Unset, or not a registrable domain apart from `DOMAIN` (a subdomain of it, or a parent, is refused): no demo inbox, and `/v2/start` still issues sessions. It must be its own Cloudflare zone with Email Routing sending every address to this Worker. Also refused as an owner email, with its subdomains. |
| `START_DEMO_DAILY_CAP` | 1000 | Demo inboxes issued in any 24 hours. Past it, sessions come with `demo: null`. |
| `START_HOURLY_CAP` | 200 | Sessions `POST /v2/start` issues in any hour, across all callers. Past it, `503 start_busy`. |
| `DEMO_FROM` | `demo@DOMAIN` | The From of the message `POST /v2/demo/send` writes into a demo inbox, and the only From a demo inbox accepts by mail (verified, exact match). No mail is sent for the demo, so it needs no Resend setup, but it must not be the owner-code sender (`MAIL_FROM`): that one must never reach a demo inbox. On staging, where `MAIL_FROM` is `noreply@shellmail.ai`, set it to e.g. `demo@shellmail.ai`. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | unset | Turnstile on the page that sends sign-in links, on approvals from another browser, and on keeping an agent from the owner notice (`wrangler secret put TURNSTILE_SECRET`). Answers must carry the request's hostname and the page's action (`go-link`, `go-approve`, `go-notice`), so create the widget for the hostname that serves `/go`. |

**Turnstile decision.** The sign-in link page needs both Turnstile keys. Without them it works only with `MAILER_MODE=memory` (tests, local dev). With a real mailer and no keys it **fails closed**: `GET /go/:code` answers `503` saying sign-in by link is unavailable, and its POST sends nothing. `POST /v2/start` and `/v2/start/poll` still work, and `POST /v2/owners` is the way to sign up. We chose that over a fallback because the page is the one place a script could make us email arbitrary addresses; self-hosters can create a free Turnstile widget for their hostname.

Limits:

- `POST /v2/start`: 3 an hour and 10 a day per /32 or /64, 30 a day per /24 or /48 (HMAC keys, as for owner codes), and `START_HOURLY_CAP` across all callers.
- `POST /v2/start/poll`: 120 a minute per session, counting only polls that answer at once (`wait=0`, or a session no longer pending); a pending long-poll writes no rate row. Sessions last 72 hours.
- Sign-in links: the owner-code limits (5 an hour and 10 a day per email identity, 20 an hour per narrow network, 80 per wide) and `OWNER_MAIL_DAILY_CAP`, which link mail and owner notices share with code mail. A link lasts 24 hours and allows 5 POSTs. One live link per email, and one email per session: once a link was sent, links to another email are refused (`409`). The link is stored before it is mailed.
- Per user code: 10 attempts a day (link requests, failed Turnstile checks included, and approve or deny decisions). Codes or links that match nothing: 30 an hour per /24 or /48, then `429`; and 2,000 an hour across everyone, then `503` for all, with a `go_abuse` count and one Sentry `go_miss_flood` message an hour.
- Approving with an email that already has an owner is held to that owner's token limits (20 an hour, 50 live), needs the code typed from the owner's agent, and needs the mail budget for the notice to the owner (else `503`, nothing approved). The added token holds at most 3 live inboxes for 24 hours or until the owner keeps it from the notice; the notice link (30 days) can revoke it by POST.
- Demo inbox: 1 per session, 1 hour, 3 messages, 64 KB, never a body in R2. `POST /v2/demo/send` writes its message directly (marked `verified-demo`), sending no mail; by mail it accepts only the demo sender.

Retention runs two more steps, `unclaimed` and `start_sessions` (both reported to Sentry by name on failure): unclaimed owners past 72 hours (or denied) lose their inboxes, mail, links, sessions, audit rows, tokens and owner row. Those that never had an inbox go in bulk, up to 1,000 a run in six statements; those with a demo inbox at most 100 and `RETENTION_MAX_INBOXES` a run. Expired sessions of approved owners go with their links.

Funnel counters: the `start_funnel` event (steps `start_created`, `demo_issued`, `demo_code_sent`, `demo_code_returned`, `link_sent`, `approved`, `denied`, `expired_unapproved`, by client channel), `owner_code_email` purposes `link` and `notice`, and `go_abuse{miss_flood}`. The weekly readout prints a "First run" line.

## Phase 2 (v1 adapter, Outbound, migration)

- Phase 2: apply D1 migrations 0012-0014 before deploying the Worker: the v1 adapter, Outbound and the inbound thread ids use its tables and columns. `wrangler d1 migrations apply` runs 0010 and 0011 (Stage A) first if a database lacks them; 0012 touches none of their tables or columns.
- Phase 2 secrets (owner-run, `npx wrangler secret put <NAME>`): `RESEND_API_KEY` (already needed for owner codes; now also for Full-token sending) and `RESEND_WEBHOOK_SECRET` (the signing secret of the Resend webhook to `/internal/resend/events`). Without the second, bounces are not tracked and no token is suspended automatically.
- Sending from an address needs its domain verified with Resend (`shellmail.ai` for production; staging's `v2test.shellmail.ai` separately). Production uses the same Resend account as v1, so reputation and suppression lists carry over.
- Send limits, on top of each token's plan quota (all optional vars): `SEND_OWNER_DAILY_CAP` (default 200 a rolling 24 hours per owner, across all their Full tokens) and `SEND_GLOBAL_DAILY_CAP` (default 500 across the server). Over either: `429 send_capacity_reached`. **Capacity**: owner code mail (Stage A's sign-in links and owner notices included) and Full-token sends share the Resend plan's daily allowance, so set `SEND_GLOBAL_DAILY_CAP` to at most the allowance minus `OWNER_MAIL_DAILY_CAP` (Resend Free: 100 a day in all, so 20 with the default owner cap; Pro: for example 3000 and 1500).
- Kill switch: `SEND_DISABLED=on` (var or secret) refuses every Full-token send with `503 sending_disabled`. Owner code mail is not affected.
- Write freeze: `WRITES_FROZEN=on` (var or secret) answers every write on `/api/*` and `/v2/*` with `503 writes_frozen`, before authentication; reads, `/health`, inbound mail and the Resend events endpoint go on. It is the first step of a rollback to v1 (docs/cutover-runbook.md, R1).
- Who may create new Full tokens: `FULL_TOKEN_POLICY` is `operator` (default: only owners with `owners.full_tokens_allowed = 1`, set for every migrated owner and otherwise by an operator SQL update) or `age:N` (owners at least N days old). Others get `403 full_not_enabled`.
- Stage A tokens: an unclaimed token (from `POST /v2/start`, not yet approved) and an agent added to an existing account on probation never reach a v1 path (`/api/*`), and `PATCH /v2/tokens/:id` refuses to raise a token on probation to Full (`409 on_probation`). `GET /v2/me` is for approved tokens only (`403 claim_required` before).
- v1 recover spends the owner-mail budget (`OWNER_MAIL_DAILY_CAP`) like v2 recover, keys its rate limits with `RATE_KEY_SECRET`, and never mails a reserved domain (`TRY_DOMAIN` included). v1 webhooks may not point at `DOMAIN`'s or `TRY_DOMAIN`'s zone.
- Retention runs three more steps, `messages` (mail past an inbox's `message_ttl_days`, 7 for migrated addresses), `sent` (sent mail after 7 days) and `v1_deletions` (rollback tombstones after 30 days), reported to Sentry by name on failure.
- Migration numbering: 0010 and 0011 are Stage A's; Phase 2 is 0012, with 0013 (indexes for threads and tombstones) and 0014 (the migration's delta run) from its review.
- Bounces (`/internal/resend/events`): only `bounce.type` "Permanent", or an event with no `bounce.type` at all (read as permanent, the stricter way), counts toward suspension; "Transient", "Undetermined" and anything else are recorded as `bounced_soft`. A message's status only moves up (`bounced_soft` < `bounced` < `complained`), so late or out-of-order events never undo one. Suspension follows the address through `POST /api/recover`.
- v1 recover: 10 an hour per /32 or /64, 40 per /24 or /48, 3 per address; after 20 requests in a day that matched nothing, recovery pauses for everyone (`503 recover_busy`) until the oldest is a day old, so guesses cannot use up the owner-mail budget.
- Routes and custom domains are never put in `wrangler.jsonc` (`test/deploy-config.test.ts` enforces it). shellmail.ai's routing is changed by hand at cutover: `docs/cutover-runbook.md`.
