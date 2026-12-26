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
| `DEMO_FROM` | `demo@DOMAIN` | Sender of `POST /v2/demo/send`, and the only From a demo inbox accepts (verified, exact match). It must be on a domain verified with Resend, and must not be the owner-code sender (`MAIL_FROM`): that one must never reach a demo inbox. On staging, where `MAIL_FROM` is `noreply@shellmail.ai`, set it to e.g. `demo@shellmail.ai`. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | unset | Turnstile on the page that sends sign-in links (`wrangler secret put TURNSTILE_SECRET`). |

**Turnstile decision.** The sign-in link page needs both Turnstile keys. Without them it works only with `MAILER_MODE=memory` (tests, local dev). With a real mailer and no keys it **fails closed**: `GET /go/:code` answers `503` saying sign-in by link is unavailable, and its POST sends nothing. `POST /v2/start` and `/v2/start/poll` still work, and `POST /v2/owners` is the way to sign up. We chose that over a fallback because the page is the one place a script could make us email arbitrary addresses; self-hosters can create a free Turnstile widget for their hostname.

Limits:

- `POST /v2/start`: 3 an hour and 10 a day per /32 or /64, 30 a day per /24 or /48 (HMAC keys, as for owner codes).
- `POST /v2/start/poll`: 120 a minute per session. Sessions last 72 hours.
- Sign-in links: the owner-code limits (5 an hour and 10 a day per email identity, 20 an hour per narrow network, 80 per wide) and `OWNER_MAIL_DAILY_CAP`, which link mail and demo mail share with code mail. A link lasts 24 hours and allows 5 POSTs. One live link per email.
- Per user code: 10 attempts a day (link requests, failed Turnstile checks included, and approve or deny decisions). Codes or links that match nothing: 30 an hour per /24 or /48, then `429`.
- Approving with an email that already has an owner is held to that owner's token limits (20 an hour, 50 live).
- Demo inbox: 1 per session, 1 hour, 3 messages, 64 KB, demo sender only, never a body in R2.

Retention runs two more steps, `unclaimed` and `start_sessions` (both reported to Sentry by name on failure): unclaimed owners past 72 hours (or denied) lose their inboxes, mail, links, sessions, audit rows, tokens and owner row, at most 100 and `RETENTION_MAX_INBOXES` a run; expired sessions of approved owners go with their links.

Funnel counters: the `start_funnel` event (steps `start_created`, `demo_issued`, `demo_code_sent`, `demo_code_returned`, `link_sent`, `approved`, `denied`, `expired_unapproved`, by client channel), and `owner_code_email` purposes `link` and `demo`. The weekly readout prints a "First run" line.
