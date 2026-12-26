# Deploy notes

- Apply D1 migrations 0007 and 0008 before deploying the Worker: it reads and writes `messages.sender_site` and `purge_queue`.
- Messages stored before 0007 have no `sender_site`, so an inbox with an anchor (`for`, or `from_domain`) withholds them.

## Owner signup gate

- Owner emails on `DOMAIN` or any subdomain of it, and on the `.invalid`, `.test`, `.example` and `.localhost` TLDs, are refused (`400 invalid_email`). Optional var `RESERVED_EMAIL_DOMAINS` (comma list) refuses more domains and their subdomains; add `TRY_DOMAIN` there when it exists, and any other domain that serves ShellMail inboxes (staging's `DOMAIN` is `v2test.shellmail.ai`, so staging lists `shellmail.ai` here).
- Code and verify rate limits count the requester's network, never the raw IP: `rate_events` keys are `HMAC-SHA256(RATE_KEY_SECRET, prefix)` for the /32 (IPv4) or /64 (IPv6), and for the wider /24 or /48. Limits per hour: code requests 20 per narrow bucket and 80 per wide one; verify calls 30 and 120 (wide is 4x narrow, so a small office or carrier NAT is not blocked by one user, while one /48 cannot fan out into thousands of fresh /64 buckets).
- **Hosted deployments must set `RATE_KEY_SECRET`** (`wrangler secret put RATE_KEY_SECRET`, and with `--env staging`). With the Resend mailer and no secret, signup, recover and verify fail closed with `503 rate_limit_unavailable` and log `rate_key_secret_missing`. Only `MAILER_MODE=memory` (tests, local dev) falls back to a fixed, public dev key, logging `rate_key_secret_unset` once. Rotate it monthly; a rotation simply starts every bucket fresh.
- Per-email code limits (5 an hour, 10 a day) are keyed by `HMAC-SHA256(RATE_KEY_SECRET, "email:" + identity)` too, so `rate_events` holds no address.
- Rows written before this change hold raw IPs and emails (`code-ip:<ip>`, `verify-ip:<ip>`, `code:<email>`, `code-day:<email>`); retention deletes them within 25 hours of the deploy.
- Owner code mail has a global budget: optional var `OWNER_MAIL_DAILY_CAP` (default 80, leaving headroom under Resend Free's 100 a day) caps code emails across all owners in any rolling 24 hours. At the cap, signup and recover answer `503 mailer_busy` with `retry_after_hours` and "Try again in N hours.". On Resend Pro, raise it (for example to 1500). A slot is spent just before each send, so a send that then fails still counts. Recover spends one whether or not the account exists, so the budget left over does not reveal accounts.
- `POST /v2/tokens` is limited per owner: 20 an hour (`429 rate_limited`) and at most 50 live (unrevoked) tokens (`429 too_many_tokens`). Owners already over 50 keep their tokens but cannot mint more until they revoke some.
