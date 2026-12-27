# The v1 contract, as published

Phase 2 serves ShellMail v1's API from v2 for Full tokens. This file records what v1 promises **in public**, and what v2 does where the public documents are silent. It was written only from these sources (fetched 2026-12-26), never from v1's code:

| Source | What it covers |
|---|---|
| https://shellmail.ai/openapi.json (ShellMail API 1.3.0) | **The reference for shapes and statuses**: every `/api/*` path, request bodies, response schemas (EmailSummary, Email, SentEmailSummary, ThreadSummary, Thread) |
| https://shellmail.ai/llms.txt | Endpoints, limits, webhook payload, `/api/auth/*`, CLI commands, `SHELLMAIL_API_URL` |
| https://shellmail.ai (homepage) | Endpoint list, plan limits, 7-day retention, burst limits, HMAC-signed webhooks |
| npm `@shellmail/sdk` 1.3.0 README | SDK methods; `getOtp({timeout, from, since})`; `baseUrl` option |
| npm `shellmail-mcp` 1.3.0 README | MCP tool names; `SHELLMAIL_TOKEN`, `SHELLMAIL_API_URL` |
| npm `shellmail` 1.5.0 | No README is published; CLI commands come from llms.txt |
| ClawHub skill `shellmail` 1.4.0 SKILL.md (API table) | Endpoints; 14-day address hold |

Where they disagree, openapi.json wins. The executable form of this contract is `test/v1-contract/contract.ts`: each case names its source. The published clients themselves are run against staging before cutover (docs/cutover-runbook.md, B5).

## Endpoints

All need `Authorization: Bearer <token>` except where marked. v2 serves them to tokens with the **Full** profile only; any other token gets `403 not_in_profile`.

| Endpoint | v1 (openapi.json unless noted) | v2 |
|---|---|---|
| `GET /health` (no auth) | `{service, status, domain}` | `{ok: true, service: "shellmail", status: "ok", domain}` |
| `GET /api/mail` | `unread`, `limit` (50, max 100), `offset`; `{address, unread_count, emails: EmailSummary[]}` | Same. Archived mail is left out unless `archived=true` |
| `GET /api/mail/:id` | `Email`; 404 | Same, plus `to_addr`, `message_id`, `in_reply_to`, `sender_verified`, `flags`. Reading does not mark as read |
| `PATCH /api/mail/:id` | `{is_read?, is_archived?}`; 200 | Both accepted; returns `{ok, id, is_read, is_archived}` |
| `DELETE /api/mail/:id` | 200, permanent | `{ok, id, deleted: true}` |
| `GET /api/mail/otp` | `timeout` (ms, max 30000), `from`, `since`; `{found, code\|null, link\|null, from, subject, email_id, received_at}` | Same. A mail with only a link is found (`code: null`). Not found: `{found: false, code: null, link: null}`. Adds `sender_verified`. **With `from`, only mail whose sender v2 verified, on that site** (an agent waiting for `github.com` gets GitHub's code or nothing); without `from`, any sender, as v1. Each poll looks at the newest 50 messages (after `since`, or of the last 24 hours without it); waiting polls every second for 10 s, then every 2 s |
| `GET /api/mail/search` | `q` (subject, body, sender), `from`, `has_otp`, `limit` (20, max 100); `{count, emails}` | Same. Body means the visible text part, first 20,000 characters; mail copied from v1 is searched the same way. Case-insensitive for non-ASCII text too. An owner who discards bodies (`discard_bodies`) keeps no body text, so only subject and sender are searched |
| `POST /api/mail/send` | requires `to, subject, body_text`; `body_html?`, `reply_to_id?`; **201** `{ok, id, message_id}`; 429; 503 | Same. One recipient. With `reply_to_id`, `to` and `subject` may be left out (they default to the original's sender, lowercased, and `Re: <subject>`). Refused (`400`, `field: "to"`): an address on this server's own domains (no loops), control characters in `to` or `subject`. Punycode TLDs are accepted. Request bodies over 1 MB: `413 too_large` |
| `GET /api/mail/sent` | `limit` (50, max 100), `offset`; items `{id, to_addr, subject, received_at, message_id}` | Same; `received_at` is the send time. Adds `body_text`, `body_html`, `status`, `thread_id` |
| `GET /api/mail/threads` | `limit` (20, max 100), `offset`; `{threads: ThreadSummary[], count}` | ThreadSummary: `{thread_id, subject, message_count, unread_count, last_message_at, last_message: {id, from_addr, from_name, to_addr, direction, received_at}}`; includes sent mail |
| `GET /api/mail/threads/:id` | `Thread`; 404 | `{thread_id, subject, message_count, messages, has_more}`; each message `{id, from_addr, from_name, to_addr, subject, body_text, body_html, direction: "inbound"\|"outbound", received_at, is_read, message_id}`. At most the newest 50 messages, oldest first; `offset` pages back. Only the newest 10 carry bodies; the others have `body_text: null`, `body_html: null` and `body_omitted: true` (read them with `GET /api/mail/:id`). `message_count` is the whole thread |
| `PUT /api/webhook` | `{url, secret?}` → `{ok, url, secret}` | Same. A caller's secret is 16-256 printable ASCII characters; otherwise v2 makes `whsec_...`. https on port 443, public hosts only (below) |
| `GET /api/webhook` | `{configured, url, has_secret}` | Same; the secret is never shown again |
| `DELETE /api/webhook` | 200 | `{ok, deleted}` |
| `POST /api/recover` (no auth) | `{address, recovery_email}`; **200** whether or not it matched | Same, for addresses migrated from v1 only. The new token replaces the old one **at its first use**; until then both work |
| `DELETE /api/addresses/me` | 200; deletes address and all mail; name held 14 days (SKILL.md) | Deletes mail, revokes the token and any pending replacement. The address is never handed out again |
| `POST /api/addresses` (no auth) | `{local (2-64), recovery_email}`; 201, 409 | **`410 gone`**, "Upgrade with: npx shellmail@2 setup" (spec section 9) |
| `GET /api/auth/status` | llms.txt only: `{address, plan, daily_limit, authentication}` | Same; adds `sent_today`; `authentication: {recovery_email_verified, send_suspended}` |
| `POST /api/auth/verify-recovery/request`, `/confirm` | llms.txt only | As before; always `202` for request |

**EmailSummary** (lists, search): `id, from_addr, from_name, subject, received_at, is_read, otp_code, otp_link, expires_at`; **Email** adds `body_text, body_html, is_archived`. `subject` is always a string: `""` where v2 withheld a Subject the sender's signature did not cover (it is never filled from the raw message), in every view. `expires_at` is `received_at` plus the address's retention (7 days for migrated addresses), or `null` when the address keeps mail indefinitely. v2 adds `thread_id`, `sender_verified` and `flags`.

**Errors**: v1's documents show `{"error": "<message>"}`. On `/api/*` v2 answers `{"error": "<message>", "code": "<code>", "next_step": "<hint>"}`: `error` stays the human message, so a v1 client that prints it still works; `code` is what scripts should test. `/v2/*` keeps v2's own shape.

**Webhook delivery** (`email.received`): the payload documented in llms.txt, signed with `X-ShellMail-Signature: <hex HMAC-SHA256 of the raw body, keyed with the secret>`. Slack and Discord URLs get a one-line message instead. One attempt, 10-second timeout, redirects never followed. Refused URLs: anything but https on 443, credentials in the URL, IP literals, special-use names (`.local`, `.internal`, `.test`, ...), `*.workers.dev`, `*.pages.dev`, and the service's own zone.

## Full is v1's raw behavior

The v1 paths show every message, verified sender or not, with its body as sent, as v1 did. v2 adds `sender_verified` and `flags` so a careful client can tell. Codes and links come from v2's extraction, so text hidden from a human reader is never offered as `otp_code`. A Full token calling v2's Sandbox endpoints gets the Sandbox view, sender checks included. Mail copied from v1 is marked unverified (its authentication was never recorded), so no Sandbox view ever shows it.

## Where the public documents are silent

Settled by openapi.json since the first draft: the list item fields, the OTP not-found shape and `since`, search reaching bodies, search and list limits (100), send's 201 and required `body_text`, recover's 200, the thread shapes and `direction` values, the webhook GET/PUT shapes and custom secret, the sent item fields, `expires_at`, and `/health`.

Still open; "owner" marks the ones in the plan's open decisions.

1. PATCH and DELETE response bodies (openapi: "200", no schema): `{ok: true, ...}`.
2. `from` filter: domain, substring or address? v2: the sender's domain or a subdomain of it; a value with `@` must equal the whole address. `from=github.com` does not match `evilgithub.com`.
3. Archived mail in the default list: v2 leaves it out.
4. The daily send window: v2 counts the last 24 hours, and every send it handed to the provider counts, failed ones too (a send that timed out may still have gone out; counting it stops a retry from sending twice past the quota). Server-wide caps (per owner, global) can refuse a send under the plan quota: `429 send_capacity_reached`.
5. Send: one recipient only; no display name on From.
6. Webhook signature format, retries and whether http URLs were allowed (owner, D1). http webhooks are dropped by the migration and counted.
7. Threads: the id format (v2: `th_` + 16 base32 characters) and how v1 grouped messages (v2: References root, then In-Reply-To, then Message-ID).
8. Error codes and statuses beyond 429/503 for send: v2 uses `429 send_quota_exceeded` (with `daily_limit`), `429 rate_limited` (burst), `403 send_suspended`, `503 sending_disabled`.
9. How a token reaches the Reef plan, and retention per plan ("7 days (free tier)"): v2 keeps 7 days for every migrated address (owner, D4).
10. The 14-day address hold and reclaiming through `POST /api/addresses`: signup is gone in v2; every v1 name, live or held, is reserved in `v1_reserved_names` and never handed out (D10).
11. `/api/auth/*` is in llms.txt but not in openapi.json: v2 serves it as llms.txt describes (owner, D12).
12. The `authentication` object of `/api/auth/status`.
13. MCP tool list: llms.txt names 10 tools, the shellmail-mcp README 8 (no threads tools). `GET /v2/me` lists all 10 for a Full token.
14. The ClawHub `addresses` command ("show current address info") has no documented endpoint; v2 serves none (clients can use `GET /api/auth/status` or `GET /v2/me`).
15. Whether reading an email marks it read: v2 does not.
16. Whether recover revoked the old token at once: v2 waits for the new token's first use, so a stranger's recover request cannot cut an agent off.
