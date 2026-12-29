# Deploy notes

- Apply D1 migrations 0007 and 0008 before deploying the Worker: it reads and writes `messages.sender_site` and `purge_queue`.
- Messages stored before 0007 have no `sender_site`, so an inbox with an anchor (`for`, or `from_domain`) withholds them.
- Apply migrations 0010 and 0011 before deploying Stage A (the no-signup first run): the Worker reads `owners.tier` on every agent request and writes `start_sessions` and `owner_codes.session_id`.
- Apply migration 0012 before deploying the Worker that requires `for`: it reads and writes `inboxes.any_sender`. The migration marks every existing inbox without `for` as `any_sender`, so those keep working as before.
- Mail that arrives between applying 0013 and deploying the new Worker is stored by the old Worker, so it gets `requested = 0` and is never handed over: a signup in progress during the deploy needs the site to resend its code.
- Apply migration 0013 before deploying the Worker that hands each code over once: it reads and writes `inboxes.last_wait_at`, `messages.requested` and `messages.delivered_at`. `messages.requested` is added as `NOT NULL DEFAULT 0`, which backfills every older message as not requested without rewriting any row (SQLite stores the default once), so no code stored before the migration is ever handed over; the agent asks the site to resend. It also creates `code_retries` (wait_for_code's `retry_key`; rows are deleted with their inbox and by retention after an hour).
- Apply migration 0014 before deploying the Worker that holds device, sign-in, app-access and account-change mail for the owner: it reads and writes `messages.held_reason` and `owners.held_digest_at`. Mail stored before it is never held (and, after 0013, never handed over either).
- Apply migrations 0015 and 0016 before deploying the Worker with the per-site and live-inbox caps: it reads and writes `inboxes.site_key`, and 0016 adds `retired_addresses` with two triggers (an address whose row is deleted, as retention does for unclaimed owners, is kept there and can never be inserted again). 0015 backfills `site_key` from `for_domain` as stored, so in the first window an older inbox for a subdomain (`login.github.com`) counts apart from its site.
- Per-owner inbox caps: optional vars `SITE_INBOX_CAP` (default 2) and `SITE_INBOX_WINDOW_DAYS` (default 30, at most 365): inboxes one owner may create for the same site (registrable domain of `for`; `any_sender` inboxes are one bucket) in a rolling window, deleted and expired ones included, then `429 site_cap_reached`. `LIVE_INBOX_CAP` (default 10, at most 500): live inboxes per owner, then `429 inbox_cap_reached`. A value that is not a whole number of at least 1 means the default. Refusals are counted as `inbox_refused{reason: site_cap | live_cap}`.
- Held-mail digest: after each hourly retention run, owners with new held mail from verified senders get one email a day (counts per site and how to read them; no codes, links or subjects), at most 50 owners a run. Digests have their own cap, optional var `HELD_DIGEST_DAILY_CAP` (default 20 in any rolling 24 hours), never more than a quarter of `OWNER_MAIL_DAILY_CAP`, so signup, sign-in and recovery mail always keeps at least three quarters. Each digest also spends one slot of `OWNER_MAIL_DAILY_CAP`. The owner is claimed before any budget is spent, so overlapping runs spend one unit. When a cap is reached the run stops and the rest are told later. Unclaimed owners get none.
- Optional var `CODE_GRACE_MINUTES` (whole minutes, 1 to 1440, default 15): how long after an inbox is created, or after the agent's latest wait on it, arriving mail may hand its code to the agent. Mail arriving later is reported as `409 arrived_unrequested`. Raise it if your agents' signups often take longer; lowering it narrows the time in which a page that tricks the agent could get a code mailed to it and handed over.

## Trust pages

`GET /abuse`, `GET /.well-known/security.txt`, `GET /domains`, `GET /agents.md` and `GET /llms.txt` (see
[Public endpoints](api.md#public-endpoints)) are built from this deployment's settings, so a self-hosted copy
publishes its own values. Two optional vars:

| Var | Default | What it does |
|---|---|---|
| `CONTACT_DOMAIN` | `DOMAIN` | The domain of the `abuse@` and `security@` addresses on `/abuse` and in `security.txt`. Set it when those mailboxes live elsewhere (for example on your website's domain). A value that is not a host name means the default |
| `EXTRA_MAIL_DOMAINS` | unset | Comma list of more domains your addresses live on (one you are moving off, say), published at `/domains` after `DOMAIN` and `TRY_DOMAIN`. Publishing only: inboxes are still created on `DOMAIN` alone. Malformed entries are skipped |

- `abuse@` and `security@` are reserved local parts, so no inbox ever takes them, and the Worker rejects mail to
  addresses that are not inboxes. If `CONTACT_DOMAIN` is your mail domain, add Email Routing custom-address
  rules that forward `abuse@` and `security@` to a mailbox a person reads; Cloudflare applies those before the
  catch-all rule that sends mail to the Worker.
- `security.txt` names the upstream repository's GitHub private vulnerability reporting as its second
  `Contact`, since reports about the software belong upstream whoever runs it. Its `Expires` is computed per
  request, so it never goes stale.
- The site opt-out at `/.well-known/shellmail-optout` that `/abuse` describes is planned, not built: until it
  is, opt-out requests arrive at `abuse@` and are handled by hand.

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

- `POST /v2/start`: 10 an hour and 20 a day per /32 or /64, 30 a day per /24 or /48 (HMAC keys, as for owner codes), and `START_HOURLY_CAP` across all callers. A refusal is `429 rate_limited` with `retry_after_s` and a `next_step` naming the wait and the UTC time it ends.
- `POST /v2/start/poll`: 120 a minute per session, counting only polls that answer at once (`wait=0`, or a session no longer pending); a pending long-poll writes no rate row. Sessions last 72 hours; an approved one is kept for poll until 7 days after approval.
- Sign-in links: the owner-code limits (5 an hour and 10 a day per email identity, 20 an hour per narrow network, 80 per wide) and `OWNER_MAIL_DAILY_CAP`, which link mail and owner notices share with code mail. A link lasts 24 hours and allows 5 POSTs. One live link per email, and one email per session: once a link was sent, links to another email are refused (`409`). The link is stored before it is mailed.
- Per user code: 10 attempts a day (link requests, failed Turnstile checks included, and approve or deny decisions). Codes or links that match nothing: 30 an hour per /24 or /48, then `429`; and 2,000 an hour across everyone, then `503` for all, with a `go_abuse` count and one Sentry `go_miss_flood` message an hour.
- Approving with an email that already has an owner is held to that owner's token limits (20 an hour, 50 live), needs the code typed from the owner's agent, and needs the mail budget for the notice to the owner (else `503`, nothing approved). The added token holds at most 3 live inboxes for 24 hours or until the owner keeps it from the notice; the notice link (30 days) can revoke it by POST.
- Demo inbox: 1 per session, 1 hour, 3 messages, 64 KB, never a body in R2. `POST /v2/demo/send` writes its message directly (marked `verified-demo`), sending no mail; by mail it accepts only the demo sender.

Retention runs two more steps, `unclaimed` and `start_sessions` (both reported to Sentry by name on failure): unclaimed owners past 72 hours (or denied) lose their inboxes, mail, links, sessions, audit rows, tokens and owner row. Those that never had an inbox go in bulk, up to 1,000 a run in six statements; those with a demo inbox at most 100 and `RETENTION_MAX_INBOXES` a run. Approved sessions are kept until 7 days after approval (poll refuses them after that), then go with their links.

Funnel counters: the `start_funnel` event (steps `start_created`, `demo_issued`, `demo_code_sent`, `demo_code_returned`, `link_sent`, `approved`, `denied`, `expired_unapproved`, by client channel), `owner_code_email` purposes `link` and `notice`, and `go_abuse{miss_flood}`. The weekly readout prints a "First run" line.
