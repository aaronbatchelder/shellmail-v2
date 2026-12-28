# ShellMail v2

Give your agent an inbox, not the keys to everything.

Open source, self-hostable email for AI agents, safe by default. Work in progress: v2 is a clean reimplementation (see PROVENANCE.md). The design spec lives in `docs/`; the research behind it lives in `research/`.

Licensed under Apache 2.0.

## API: first run without signup

An agent with no token starts here. Nothing in this flow sends mail to anyone until a human asks for it on
the web page, and no response to the agent ever contains an owner key.

1. `POST /v2/start` (no auth), body `{"client"?: "mcp/2.0.1", "demo"?: true}`. An `email` is ignored: only the human
   types theirs, on the page.
   Returns `201`:

       {"session_secret": "sms_...", "user_code": "WXYZ-BCDF", "verify_url": "https://shellmail.ai/go/WXYZ-BCDF",
        "expires_at": "...", "poll_interval_s": 2,
        "demo": {"agent_token": "sma_...", "inbox_id": "ibx_...", "address": "...@<TRY_DOMAIN>", "expires_at": "..."},
        "message": "Ask your human to open verify_url and approve ..."}

   Keep `session_secret` out of the model's context. `demo` is `null` when the server has no `TRY_DOMAIN`, when
   you send `"demo": false`, or when the day's demo cap is reached. Limits: 10 an hour and 20 a day per network
   (/32 or /64), 30 a day per /24 or /48 (`429 rate_limited` with `retry_after_s`, and a `next_step` saying when
   to retry), and a service-wide hourly cap (`503 start_busy`).
2. Relay to the human: "To use ShellMail on real sites, open <verify_url>; check it shows <user_code>." The link
   lasts 72 hours. The page asks for their email, checks Turnstile and emails them a sign-in link (one email per
   code); the link opens a page with **Approve** and **Deny**, best opened in the same browser. Approving creates
   their account (the owner key is shown once, on that page) or, if the email already has an account, adds your
   token to it without touching its owner key: then the page asks them to type your `user_code`, they get a
   notice email that can revoke you, and for 24 hours (or until they confirm you) you may hold 3 inboxes.
3. `POST /v2/start/poll` (no auth), body `{"session_secret": "sms_...", "wait"?: 0..50}`:
   `200 {"status": "pending", ...}` until approved, then `200 {"status": "approved", "agent_token": "sma_...",
   "profile": "sandbox", "approved_by": "a•••@gmail.com", "message": ...}`. Tell your human the `approved_by`
   address. The token is the same as `demo.agent_token`: the demo token becomes the real one, so keep using it
   (with a demo token you need not poll at all: it works as soon as the human approves; `GET /v2/me` says when).
   An approved session stays pollable for 7 days after approval, even past its 72 hours. `410 session_expired` for
   a pending session after 72 hours (or an unknown secret), `410 session_denied` if the human denied. At most 120 polls a minute that answer at once; long-poll with `wait`.
   An unclaimed token stops working when the session expires.
4. Until approval the token is *unclaimed*. It may list its inboxes, read codes and emails, delete inboxes and
   call `POST /v2/demo/send` and `GET /v2/me`. Everything else answers `403 claim_required` with the `verify_url`.
5. `POST /v2/demo/send` (agent token) puts a code from ShellMail's demo sender into the demo inbox (no mail is
   sent), once per session; then wait_for_code (`GET /v2/inboxes/{id}/code?wait=30`) returns it. A demo inbox lives an hour, on a separate
   domain, and accepts only verified mail from that demo sender (3 messages of 64 KB at most). It is worth
   nothing for signing up elsewhere.
6. `GET /v2/me` (agent token) says whether the token is approved. Unapproved: `{"status": "waiting_for_approval",
   "claimed": false, "verify_url": "...", "next_step": "..."}` and nothing else. Approved: `{"status": "approved",
   "claimed": true, "profile": "sandbox", "owner": "a•••@gmail.com", "probation_until": null, "limits": {...},
   "next_step": "..."}`.

Every wait (`wait=` on the code and emails routes, and on poll) is at most 50 seconds, so a call answers before the
60 s many MCP clients allow. When `wait_for_code` finds nothing in time it answers `200 {"status": "waiting",
"code": null, "link": null, "waited_s": 30, "emails_received": 0, "next_step": "..."}`: call it again. A found
code carries `"status": "found"`. Spec section 10 lists every error.

**Privacy.** A session holds no email until the human types one (an agent cannot supply one), no message body, and
no raw IP: only an HMAC of the requester's /32 or /64 network, the two-letter country Cloudflare reports for the
request (shown on the approval page and in the owner notice), and a hash of the approving browser's cookie, for
the session's 72 hours (an approved session, which also holds the approving email, for 7 days after approval, so a
late poll still gets its token).
Rate-limit keys are HMACs too and are deleted after 25 hours. An unapproved session, its unclaimed owner, token,
demo inbox and audit rows are deleted within about an hour of expiring.

## Clients

- `clients/mcp`: a local stdio MCP server that runs this first-run flow for the agent. See its README.

## Client header

Clients identify themselves with `ShellMail-Client: <channel>/<version>`, where the channel is one of
`clawhub-skill`, `mcp`, `cli` or `sdk` (for example `ShellMail-Client: mcp/2.0.1`). The service keeps only
the channel, to count signups, first inboxes and first codes per channel. It never keeps the version or
any other text. Requests without the header still work.

## Telemetry (self-hosted, opt-in)

A self-hosted ShellMail sends nothing anywhere unless you turn telemetry on. To help the project learn how
ShellMail is used, set `TELEMETRY` to `on` (for example `"vars": { "TELEMETRY": "on" }` in `wrangler.jsonc`).
Once a week, on the Monday cron, your Worker then sends this to `https://shellmail.ai/v2/telemetry`
(or to `TELEMETRY_URL`, if you set it):

    {"schema": 1, "version": "2.0.0", "inbox_count_bucket": 10, "profile_counts_bucketed": {"sandbox": 10, "reader": 0, "full": 0}}

Counts are rounded up to 0, 1, 10, 100, 1,000, 10,000 or 100,000. Nothing else is sent: no addresses,
domains, ids, email content, or anything about your owners or agents.

The receiving end checks this exact shape and keeps only the counts and the version. To rate-limit, it keeps
a salted hash of your Worker's outgoing IP that changes daily, for 25 hours, and never the IP itself. Many
Workers share outgoing IPs, so the totals the project sees are directional, not exact. Remove the setting
to stop.

The hosted service also counts its own usage (signups, inboxes, mail received, `wait_for_code` results,
client channels) in Workers Analytics Engine, using fixed categories only, never content. A self-hosted copy
records the same counters into your own Cloudflare account if the `METRICS` binding is present, and nothing
if you remove it.
