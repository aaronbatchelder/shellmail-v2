# ShellMail v2 design

Status: draft for review · 2026-12-25

## 1. Summary

ShellMail v2 is email for AI agents that is safe by default: "Give your agent an inbox, not the keys to everything."

Every agent token carries a **profile**, enforced by the server, that decides which tools exist and what the agent may see. New tokens default to **Sandbox**: disposable inboxes that return verification codes and links, never email bodies, and cannot send.

v2 is a clean reimplementation in a new repository. It replaces the v1 Worker at shellmail.ai and keeps v1's API working for existing tokens.

## 2. Goals and non-goals

**Goals**
- G1. Safe default: a new agent token can receive codes and links and nothing else.
- G2. Profiles enforced in one place (Policy). An agent token can never raise its own profile.
- G3. Agent ergonomics: few tools, short outputs, errors that say what to do next.
- G4. ~~No breakage: v1 tokens keep working through v1's existing REST paths.~~ Superseded: v2 is a fresh start with no migration; v1 keeps running separately (section 14).
- G5. Measurable safety: the security benchmark runs against the real service in CI and per release.
- G6. Self-hostable: the same code runs hosted and self-hosted on Cloudflare, with a Deploy-to-Cloudflare button.

**Non-goals for this release**
- Sending, for any profile. No v2 token can send at launch. Sending (Correspondent) comes after Reader, under rules the owner sets once and the server enforces, not per-message approvals: see `2026-12-28-correspondent-sending-design.md`.
- Agent identity protocol (designed later; Policy leaves room for it).
- Billing changes, dashboard UI beyond owner-key API and CLI.

## 3. Clean-rewrite rule

v2 is written from this spec and from v1's public interface (README, `openapi.json`, `llms.txt`, CLI help), never from v1 source code. See `PROVENANCE.md`. Data migration reads v1's production tables; that is data access, not code reuse.

## 4. Credentials and profiles

**Owner key** (held by the human): creates, labels, changes and revokes agent tokens; sets owner settings and webhooks; reads stored bodies and the audit log; sees every inbox the owner has.

**Becoming an owner:**
1. `POST /v2/owners {email}` sends a 6-digit code to that email (rate-limited per email and IP).
2. `POST /v2/owners/verify {email, code}` returns the owner key and a first agent token with the Sandbox profile. Codes expire after 15 minutes and are invalidated after 5 wrong guesses.
3. Recovery: `POST /v2/owners/recover {email}` sends a code; verifying it issues a new owner key and revokes the old one. Agent tokens are unaffected.

**Becoming an owner from the agent's first call (device flow, Stage A of `docs/research/2026-12-26-no-signup-inbox-proposal.md`):**
1. An agent with no token calls `POST /v2/start`. It gets a session secret (kept out of the model's context), a user code (8 letters of the RFC 8628 alphabet, shown as `WXYZ-BCDF`), a `verify_url` and, when the server has a `TRY_DOMAIN`, a demo inbox with its agent token. Nothing is mailed.
2. Its human opens `verify_url` (valid 72 hours) in a browser, types an email (never prefilled: the agent cannot suggest one), passes Turnstile and gets a sign-in link (valid 24 hours). The page and the mail are held to the same gate as owner codes. Once a link went to one email, the session refuses links to any other (`409`); the agent can start again. Sending the link sets a random `__Host-` cookie (HttpOnly, Secure, SameSite=Lax) in that browser and stores its hash on the session. Opening the link shows the client and the requester's country, with Approve and Deny buttons; only a POST decides. From the browser that asked, that is all; from any other (a second device, a form-submitting mail scanner, an agent with curl) the POST must also pass Turnstile.
3. Approve with a new email turns the session's unclaimed owner into a verified owner. Approve with an email that already has an owner is guarded against consent phishing: the page warns, does not show the code and requires the owner to type the code their own agent shows; the owner is mailed a notice (client, country, time) whose link revokes the agent by POST, or keeps it; and the token is on probation (at most 3 live inboxes, `403 probation_limit`) for 24 hours or until the owner keeps it. The session's token and demo inbox then move to that owner, whose key is neither rotated nor shown. This path never calls `POST /v2/owners/verify`. Deny revokes the token.
4. `POST /v2/start/poll` then returns the session's agent token with `approved_by`, the approver's email masked (`a•••@gmail.com`), which the agent shows its human. The token is the same as the demo's (the demo token becomes the real token; no new token is issued, and approval never changes it), derived from the session secret, so the server never stores it. An agent holding the demo token need not poll at all: the token works on every Sandbox route the moment the human approves, and `GET /v2/me` reports it. An approved session stays pollable for 7 days after approval (always past its 72 hours), so an agent without a demo, which gets its token only from poll, is not locked out by polling late. An unclaimed token is refused once its owner's `unclaimed_expires_at` passes, whether or not retention has run.

**The owner key is shown only to the human, in a browser or the CLI, never in a tool result or any response an agent receives.**

**Unclaimed tier.** Until approval, the session's owner is *unclaimed*: a placeholder email on `.invalid`, an owner key nobody holds, fixed settings (1-hour inboxes, no `keep`, bodies discarded), deleted 72 hours after creation. An unclaimed token may use only `GET /v2/inboxes`, `GET /v2/inboxes/{id}/code`, `GET /v2/inboxes/{id}/emails`, `DELETE /v2/inboxes/{id}`, `POST /v2/demo/send` and `GET /v2/me` (which tells it only that it waits for approval, and the `verify_url`); every other route answers `403 claim_required` with the `verify_url` (deny by default: a route's rule must say `unclaimed: true`). Its one demo inbox is on `TRY_DOMAIN`, a separate registrable domain, and accepts only verified mail from ShellMail's demo sender. An anonymous inbox for real sites (Stage B) is specified in the proposal and not built.

**Agent token** (given to the agent): uses only the tools its profile allows. It cannot create tokens, change profiles, configure webhooks (exception: Full tokens, through v1's webhook paths, for their own inbox), or read the audit log.

**Inbox visibility:** an agent token sees only inboxes it created plus inboxes the owner assigned to it. The owner key sees all of the owner's inboxes. Full ⊇ Reader ⊇ Sandbox: a token may call every v2 endpoint its profile or a lower profile allows.

If `POST /v2/owners` gets an email that already belongs to an owner (including a migrated v1 owner), it sends a recovery code instead. The response is the same either way, so it does not reveal whether an account exists.

A Full token calling v2 Reader endpoints gets the labelled view regardless of `reader_mode`; raw access stays on v1 paths.

**Profile choice at setup:** `setup` asks "What will your agent use email for?" with three options: (1) verification codes and links (recommended, Sandbox), (2) reading emails (Reader), (3) reading and sending (Full). The first agent token gets the chosen profile; the answer is stored on the owner's own record (never in logs or the audit log) and reported only as aggregate counts, to learn which use cases people need. Until Reader ships (phase 3), option 2 explains it is coming and offers Sandbox or Full.

**Reader mode** is a per-token setting chosen by the owner: `labelled` (default) or `quarantine`. In `quarantine`, `read_email` returns metadata only and `ask_email` exists; in `labelled`, `ask_email` does not exist.

| Profile | Tools | What the agent sees |
|---|---|---|
| Sandbox (default) | `create_inbox`, `wait_for_code`, `wait_for_email`, `list_emails`, `delete_inbox` | Codes, links, sender, subject, sender-verification result, warnings. Never a body |
| Reader | Sandbox plus `read_email`, `search`, `threads`, optional `ask_email` | Bodies wrapped in untrusted-content labels, hidden text stripped, high-risk requests held. Optional quarantine mode: bodies withheld, `ask_email` answers through the quarantined reader. Verified owner notes on forwarded mail marked as owner instructions |
| Full (superseded) | Not offered | Was raw v1 behavior with sending, for migrated v1 tokens. Dropped: v2 does not migrate v1 users and has no sending at launch |
| Correspondent (after Reader) | Sandbox or Reader tools, plus `send_email`, `reply_email`, `list_sent` | What its read level allows. Sends only from its own agent-marked address, within the policy the owner set once at approval: recipient rules, caps, content checks. The owner hears only about exceptions; per-message review is opt-in per rule. See `2026-12-28-correspondent-sending-design.md` |

**Enforcement**
- Policy is deny-by-default. Each endpoint and MCP tool declares the profiles that may call it; anything undeclared is refused.
- MCP `tools/list` returns only the tools the token's profile allows.
- REST calls outside the profile return `not_in_profile` (403) naming the profile that would allow it.
- Every refusal of a known owner or agent is written to the audit log. Requests with no valid credential belong to no owner; they go to the Worker logs instead, so strangers cannot grow the database.

## 5. Inboxes

- `create_inbox` requires `for` and returns `{inbox_id, address, for_domain, any_sender, expires_at}`. Without `for` it answers `400 for_required`, unless the agent explicitly opts out with `any_sender: true` (discouraged; stored on the inbox).
- `for <domain>` anchors the inbox to a site. Codes and links count only from a verified sender on that domain's registrable domain (the domain itself, its parent site or any subdomain of that site; section 9); anything else returns an immediate "ignored" result naming both domains.
- On an `any_sender` inbox, `wait_for_code` accepts `from_domain`. If neither is given, results carry `sender_check: "not checked: inbox created with any_sender"`. Inboxes created before `for` was required (migration 0012) count as `any_sender`.
- Lifetime: owner default (initially 24 hours), per-inbox `--ttl` capped by an owner maximum, and `--keep` for a named persistent inbox when the owner allows it.
- Addresses: random local part on the service domain.
- Webhooks are configured by the owner key (per owner, optionally per token) and by Full tokens through v1's webhook paths. Each delivery carries only the fields the receiving token's profile allows.
- Custom domains are not in this release.

## 6. Architecture

All on Cloudflare: Email Routing (inbound), Workers (code), D1 (metadata), R2 (raw email), Cron Triggers (cleanup).

| Unit | Responsibility | Depends on |
|---|---|---|
| Inbound | Receive, size-check, store raw, parse, record authentication results, strip hidden text, extract codes and links, scan flags, write summary | R2, D1 |
| Policy | Resolve token to profile; decide which tools exist; build the profile's view of each message; deny by default | D1 |
| API | REST endpoints (v2 and v1-compatible), thin over Policy | Policy |
| Safety (Reader) | Quarantined reader and restrict-only monitor via the AI gateway; typed outputs; can hold or withhold, never grant | Model provider |
| Audit | Append-only log; no update or delete path | D1 |
| Outbound (Correspondent, after Reader) | Not in the launch release: no token can send. Later: sending under each token's send policy (recipient rules, caps, content checks), agent-marked mail, bounce and complaint handling, auto-suspend. See `2026-12-28-correspondent-sending-design.md` | Sending provider (to be chosen), queue |
| Clients | MCP server, CLI, SDK, skill; thin over the REST API, no logic of their own | API |

The API never reads message data except through Policy. Identity (later) attaches to Policy and the owner's domain settings.

## 7. Data model (D1)

- `owners(id, email, email_verified_at, owner_key_hash, settings_json, created_at)`
- `owner_codes(email, code_hash, purpose, expires_at, attempts)`: setup and recovery codes
- `tokens(id, owner_id, token_hash, hash_scheme, profile, reader_mode, send_quota_daily, label, created_at, last_used_at, revoked_at)`: `hash_scheme` lets migrated v1 tokens keep authenticating however v1 stored them
- `inboxes(id, owner_id, created_by_token, assigned_token, address, for_domain, keep, expires_at, created_at, deleted_at)`
- `messages(id, inbox_id, received_at, from_address, from_name, subject, message_id_header, in_reply_to, thread_id, sender_domain, sender_verified, auth_json, size_bytes, r2_key, flags_json, body_retained, read_at, archived_at)`
- `extractions(id, message_id, kind, value, host, ignored_reason)`, where `kind` is `code` or `link`
- `holds(id, message_id, categories_json, created_at)`
- `sent_messages(id, token_id, inbox_id, to_address, subject, body_text, message_id_header, provider_id, status, created_at)`: Full tokens only
- `webhooks(id, owner_id, token_id, url, secret, format, created_at)`: `token_id` null means owner-wide; `secret` is stored so deliveries can be signed
- `forwarders(owner_id, address, verified_at)`
- `audit_log(id, ts, owner_id, token_id, action, target, result, detail_json)`: insert only, never contains email bodies
- `tokens` also has `probation_until`, `notice_hash` and `notice_expires_at`, for agents added to an existing account by a sign-in link
- `owners` also has `tier` (`verified` or `unclaimed`), `unclaimed_expires_at` and `origin_client` (the `channel/version` that started it), plus `first_inbox_at` and `first_code_at` for the funnel counters
- `start_sessions(id, secret_hash, user_code, email, status, owner_id, token_id, client, country, ip_bucket, created_at, expires_at, approved_at, decision_id, demo_sent_at, link_sent_at, browser_hash)`: device-flow sessions, 72 hours, or until 7 days after approval for approved ones (so up to about 10 days, including the approver's email); `ip_bucket` is an HMAC of the /32 or /64, never an IP
- `owner_codes` also holds sign-in links (`purpose = 'link'`, the token's hash, `session_id`)
- Funnel counts are Analytics Engine events (section 16), not a D1 table: the proposal's `funnel_daily` was not built

Owner settings include: default inbox lifetime, maximum lifetime, whether `--keep` is allowed, whether bodies are discarded after extraction, and audit retention (default 90 days). Audit entries outlive the inboxes they mention.

Limits (message size, inboxes per owner, request rates, and the send quota for new opt-in Full tokens) are configuration values with defaults set in the implementation plan.

## 8. Inbound flow

1. Reject mail for unknown or expired inboxes before storing anything.
2. Enforce the size limit.
3. Store the raw message in R2 under its inbox.
4. Parse headers and body; record SPF, DKIM, DMARC and ARC results. `sender_verified` is true only when the receiving server's trusted results show DMARC pass for the From domain or a passing DKIM signature aligned with it (or, later, a valid ARC chain from a registered forwarder vouches for it).
5. Strip hidden text (CSS-hidden, zero-size, same-colour, comments, zero-width characters); scan subject, sender name and body against deterministic rules.
6. Extract codes and links; keep links only on the sender's verified domain; record ignored items with a reason.
7. Write the summary to D1. Requests read the summary, not the raw message.
8. Reader inboxes: queue the monitor classification; it never blocks Sandbox.
9. Fire webhooks (HMAC-signed, profile-filtered; phase 4). `wait_for_code` and `wait_for_email` poll D1 with backoff (1s, then 2s, then 3s; 28 polls in the longest wait, 50s) until the wait ends.

**Forwarded mail:** mail from a registered forwarder is checked for the owner's own signature. The owner's added note is marked as owner instructions only when verified; the forwarded content is always untrusted. High-risk owner instructions can still require confirmation through a separate channel (Correspondent release).

**Inbound limits** (per inbox, one indexed count per delivery): at 2,000 held messages, or 300 verified messages in the last hour, all further mail is deferred (temporary failure, the sender retries). An inbox with an expiry permanently rejects unverified mail once it holds 500 unverified messages (generic text). More than 100 unverified messages in an hour defers further unverified mail. Verified mail is never rejected permanently. Exception, demo inboxes (any inbox not on `DOMAIN`, and every inbox of an unclaimed owner): only verified mail whose From is exactly the demo sender (`DEMO_FROM`, never the owner-code sender) is accepted, at most 3 messages of 64 KB, bodies never stored; anything else is rejected permanently before a row is written.

**Retention:** an hourly cron deletes expired inboxes with their D1 rows and R2 objects. Bodies are kept for the inbox's lifetime unless the owner chooses discard-after-extraction.

## 9. API surface

**v2 REST (agent token)**
- `POST /v2/inboxes` · `GET /v2/inboxes` · `DELETE /v2/inboxes/{id}`. `for` is kept as the host given (`https://app.acme.com/x` is stored as `app.acme.com`), but matching uses its *registrable domain* (`acme.com`): a verified sender passes when its registrable domain is the same, so mail from the parent or a sibling subdomain counts, and another tenant of a shared suffix does not. A bare public suffix (`co.uk`, `github.io`) is refused as `400 invalid_domain`. `from_domain` on the wait routes works the same way, and is ignored when the inbox has `for`.
- `wait_for_code` is `GET /v2/inboxes/{id}/code?wait=`; `wait_for_email` and `list_emails` are both `GET /v2/inboxes/{id}/emails` (with `?wait=` it holds the request until the page has an email; pass `after`, the last `latest_email_id`, to wait for new arrivals only).
- Waits are whole seconds, 0 to 50 (larger values are treated as 50), so a call always answers before the 60 s many MCP clients allow a tool call. `wait_for_code` defaults to 30, `wait_for_email` and `POST /v2/start/poll` to 0.
- **Each code or link is handed over once, only to a waiting agent.** The first response that includes a message's codes or links (`wait_for_code`, `wait_for_email` or `list_emails`) marks it `delivered_at`; `wait_for_code` then considers only mail that arrived after the latest delivered message, so an older code is never handed over after a newer one. A message counts only if it arrived while a wait was pending, or within `CODE_GRACE_MINUTES` (default 15) after the inbox's creation or the agent's latest wait (`inboxes.last_wait_at`, set at the start of `wait_for_code` and of `wait_for_email` with a wait); this is decided at arrival (`messages.requested`). Other mail is reported once as `409 arrived_unrequested`; listings show it with `code_withheld` (`already_delivered`, `superseded`, `arrived_unrequested`). A response lost in transit is not repeated, except to an optional `retry_key` repeated within 10 seconds (`code_retries`: a hash of token, inbox and key, and the email id). Listings show withheld mail with `subject: null`. Mail stored before migration 0013 reads `requested = 0` and is never handed over.
- **Held for the owner.** At ingest, `src/inbound/holds.ts` classifies mail by fixed phrases in the subject and visible body and by kept link paths. Mail about approving a new device or sign-in (`new_sign_in`), authorizing an app, OAuth consent or a device login (`access_grant`), or a password or email change (`account_change`) is stored with `messages.held_reason`, but only when it passes the inbox's sender rule (verified, and from the inbox's `for` site unless it takes any sender): other mail is never handed over anyway, and holding it would let any domain raise held alerts and digests. A magic sign-in link or login code (`sign_in`) is released only as the first verified email the inbox ever got from that site, since a fresh address has no account yet. A weak phrase in a signup sentence (a footer) does not hold mail; strong phrases always do. Held codes and links are never returned to the agent: `wait_for_code` reports the email once as `409 held_for_owner`, listings show `code_withheld: "held_for_owner"` and `held`, and the owner sees it in `GET /v2/owner/inboxes` (`held_count`, `held`) and downloads it with `GET /v2/emails/{id}/raw` (header `ShellMail-Held`). Owners with new held mail get one digest email a day (counts per site, no content), within `HELD_DIGEST_DAILY_CAP` (default 20, at most a quarter of the owner mail budget).
- When nothing matched before the wait ended, `wait_for_code` answers `200 {"status": "waiting", "code": null, "link": null, "waited_s": N, "emails_received": M, "next_step": "..."}`, not an error; a found code is `200` with `"status": "found"` beside the Sandbox view, `code`, `link` and `sender_check`. `wait_for_email` that finds nothing answers `200` with `emails: []` and the cursor unchanged.
- `GET /v2/me`: for an approved token `{status: "approved", claimed: true, profile, owner, probation_until, limits, next_step}`, where `owner` is the owner's email masked like `approved_by` and `limits` is `{max_wait_s, inbox_default_ttl, inbox_max_ttl, keep_allowed, max_live_inboxes, inboxes_per_hour}`; for an unclaimed one only `{status: "waiting_for_approval", claimed: false, verify_url, next_step}`. No ids and never an unmasked email.
- `POST /v2/demo/send`: writes a code from the demo sender straight into the session's demo inbox (no mail is sent, so it spends no mail budget), once per session (unclaimed tokens allowed)
- `GET /v2/emails/{id}` (Reader) · `GET /v2/search` (Reader) · `GET /v2/threads` (Reader) · `POST /v2/emails/{id}/ask` (Reader, quarantine mode)

**v2 REST (no auth)**
- `POST /v2/owners` · `POST /v2/owners/verify` · `POST /v2/owners/recover` · `GET /health`
- `POST /v2/start` · `POST /v2/start/poll` (device flow, section 4)
- `GET /go/{user_code}` · `POST /go/{user_code}` · `GET /go/link/{token}` · `POST /go/link/{token}` · `GET /go/notice/{token}` · `POST /go/notice/{token}`: HTML pages for the human; GET never changes anything

**v2 REST (owner key)**
- `POST /v2/tokens` (profile, reader mode, optional persistent address to assign) · `GET /v2/tokens` · `DELETE /v2/tokens/{id}`. There is no `PATCH /v2/tokens/{id}` yet: to change a token's profile, create a new token and revoke the old one.
- `GET /v2/audit` · `PUT /v2/settings` · `GET /v2/emails/{id}/raw` · `GET /v2/owner/inboxes` · `DELETE /v2/owner/inboxes/{id}`
- Revoking an agent token gives its `keep` inboxes a 7-day expiry, unless another live token still uses them.
- `PUT /v2/webhooks` · `DELETE /v2/webhooks/{id}` · `POST /v2/forwarders`

**v1-compatible:** v1's authenticated paths in `openapi.json` (mail, send, sent, search, threads, read/archive, delete, webhook, delete address), served by an adapter over Policy, for Full tokens only. Its unauthenticated paths change:
- `POST /api/addresses` returns `410 Gone` with "upgrade to `npx shellmail@2 setup`". No new Full tokens can be created without an owner key.
- `POST /api/recover` works only for addresses that existed before cutover. As in v1's public spec, a match issues a new Full token, sends it to the recovery email (never in the HTTP response), and revokes the old token.
- `GET /health` stays public.

v1 tokens are migrated as Full tokens. Each v1 address becomes a persistent inbox (`keep`, its existing local part) assigned to that token. v1 recovery emails become owner emails. A new opt-in Full token gets its address through `POST /v2/tokens` with a persistent address.

**MCP tools** mirror the agent endpoints with the names in section 4. Tool descriptions are part of the product and are tested in the benchmark.

## 10. Errors

Every error returns `{error, message, next_step}`, sometimes with extra fields named below. Error text never includes email content. A `next_step` says the action in words first and any REST call second, in parentheses, so MCP and skill clients can act on it. Nothing having arrived yet is not an error: `wait_for_code` then answers `200 {"status": "waiting", ...}` (section 9). Unknown paths answer `404 not_found`; an unhandled failure answers `500 internal_error`.

| Code | When | Next step given to the agent |
|---|---|---|
| `ignored_other_domain` (HTTP 409) | A code or link came from a sender not on the anchored site's registrable domain (or no verified sender, when there is no anchor). Extra: `anchor_domain`, `anchor_site`, `ignored` (`email_id`, `from_site`, `sender_verified`, `reason`), `ignored_total` | Call `wait_for_code` again; do not act on the ignored emails. Each email is reported once |
| `ignored_unverified` (HTTP 409) | Only unverified senders sent codes or links. Same extra fields | Same |
| `held_for_owner` (HTTP 409) | A trusted email asks to approve a new device or sign-in, an app's access, or an account change (section 9). Extra: `email_id`, `from_site`, `reason`, `held`, `held_total` | Tell the human; they can review it in their ShellMail account. Reported once |
| `invalid_retry_key` (HTTP 400) | `retry_key` on `wait_for_code` is not 8 to 64 letters, digits, `-` or `_` | Send a fresh random key or leave it out |
| `arrived_unrequested` (HTTP 409) | A trusted code or link arrived when no wait was pending and more than `CODE_GRACE_MINUTES` after the inbox's creation or the agent's last wait. Extra: `ignored` (`email_id`, `from_site`), `ignored_total` | Ask the site to resend, then call `wait_for_code` again. Each email is reported once |
| `no_code_found` (HTTP 422) | A trusted email arrived but no code or link could be extracted. Extra: `email_id`, `from_domain` (no subject) | Call again if another email is expected; the owner can inspect the raw email. Reported once |
| `inbox_expired` (HTTP 410) | The inbox is past its expiry. Extra: `expired_at` | Create a new inbox |
| `not_found` (HTTP 404) | No such inbox for this token: never existed, another owner's or token's, or deleted (a deleted inbox is a 404, not `inbox_expired`). Also: `after` not in this inbox, a token with no live demo inbox, an unknown token or email id for the owner, an unknown path | List inboxes or create one |
| `unauthorized` (HTTP 401) | No credential, an unknown or revoked one, or an unclaimed token past its expiry | Use a valid agent token; if none, start a new session |
| `wrong_credential` (HTTP 403) | The owner key on an agent route, or an agent token on an owner route | Use the other credential |
| `not_in_profile` (HTTP 403) | Tool not allowed for this token. Extra: `required_profile` | The profile that allows it; ask the owner |
| `claim_required` (HTTP 403) | An unclaimed token called a route its tier may not use. Extra: `verify_url`, when the session is still pending | Ask the human to open the `verify_url`; the same token then works, no new token is issued |
| `probation_limit` (HTTP 403) | An agent added to an existing account in the last 24 hours, not yet confirmed by its owner, holds 3 live inboxes | Delete one, or ask the human to confirm it from the notice email |
| `keep_not_allowed` (HTTP 403) | `keep: true` but the owner's settings forbid it | Create a normal inbox, or ask the owner |
| `forbidden` (HTTP 403) | A route rule of an unknown kind (deny by default) | Check the documentation |
| `invalid_json` (HTTP 400) | The body is not a JSON object | Send one |
| `for_required` (HTTP 400) | `POST /v2/inboxes` without `for` and without `any_sender: true` | Pass the site you are signing up for, like `{"for": "github.com"}` |
| `invalid_any_sender` (HTTP 400) | `any_sender` is not a boolean, or is `true` together with `for` | Leave `any_sender` out and pass `for` |
| `invalid_domain` (HTTP 400) | `for` or `from_domain` is not a site (or is a bare public suffix) | Pass the site's domain |
| `invalid_ttl`, `ttl_too_long` (HTTP 400) | `ttl` malformed, or over the owner's `max_ttl` (extra: `max_ttl`) | Fix `ttl` |
| `invalid_keep`, `invalid_demo` (HTTP 400) | `keep` or `demo` is not a boolean | Send a boolean or leave it out |
| `invalid_session_secret` (HTTP 400) | `session_secret` is not one `POST /v2/start` returned | Send the session's secret |
| `invalid_email` (HTTP 400) | Owner signup: not an address, or a ShellMail or reserved one | Use an address a person reads |
| `invalid_code` (HTTP 400) | Owner signup or recovery: wrong, expired or over-guessed code | Request a new code |
| `invalid_setting` (HTTP 400) | `PUT /v2/settings` field out of range. Extra: `field` | Fix the field |
| `profile_unavailable` (HTTP 400) | `POST /v2/tokens` asked for a profile not in this release | Create a Sandbox token |
| `invalid_telemetry` (HTTP 400) | `POST /v2/telemetry` body is not a telemetry report | Send the documented shape |
| `session_expired` (HTTP 410) | Polling a pending session past its 72 hours, an approved one more than 7 days after approval, or an unknown secret | Start a new session |
| `token_revoked` (HTTP 410) | Polling an approved session whose token the human has since revoked | Ask the human before starting a new session |
| `session_denied` (HTTP 410) | The human pressed Deny; the token is revoked | Ask the human before starting a new session |
| `body_discarded` (HTTP 410) | Owner raw-email download, but the body was never stored or is gone | Use the extracted code or links |
| `rate_limited` (HTTP 429) | Too many requests. From `POST /v2/start` (10 an hour and 20 a day per /32 or /64, 30 a day per /24 or /48) it carries `retry_after_s` and names the wait and its end in UTC | When to retry |
| `too_many_inboxes` (HTTP 429) | The owner's live-inbox cap (500) is reached | Delete an inbox or wait for one to expire |
| `too_many_tokens` (HTTP 429) | The owner's live agent-token cap is reached | Revoke unused tokens with `DELETE /v2/tokens/{id}` |
| `demo_already_sent` (HTTP 429) | `POST /v2/demo/send` a second time in one session | Call `wait_for_code` on the demo inbox |
| `demo_inbox_full` (HTTP 409) | The demo inbox already holds its 3 messages | Call `wait_for_code` on the demo inbox |
| `settings_conflict` (HTTP 409) | `PUT /v2/settings` raced another update | Send it again |
| `mail_send_failed` (HTTP 502) | The mail provider refused an owner code or link | Try again in a minute |
| `mailer_unavailable` (HTTP 503) | The server cannot send owner codes (misconfigured) | Try later; operators set `RESEND_API_KEY` |
| `mailer_busy` (HTTP 503) | The day's owner-mail budget (`OWNER_MAIL_DAILY_CAP`) is spent. Extra: `retry_after_hours` | Try again in the hours given |
| `rate_limit_unavailable` (HTTP 503) | Hosted server cannot key rate limits (misconfigured) | Try later; operators set `RATE_KEY_SECRET` |
| `start_busy` (HTTP 503) | `START_HOURLY_CAP` sessions were started in the last hour, across all callers | Wait up to 60 minutes, then start a new session |
| `demo_unavailable` (HTTP 503) | `DEMO_FROM` equals `MAIL_FROM` (misconfigured) | Skip the demo |
| `address_unavailable` (HTTP 503) | No free random address after several draws | Try again |
| `held` | Reader only; not built. The monitor held a high-risk request (not the Sandbox `held_for_owner`) | Risk category only; tell the human in the final reply, do not email anyone |
| `safety_unavailable` | Reader only; not built. Reader safety model unreachable | Fails closed: bodies withheld |
| `gone` | v1 signup path after cutover; not built | Upgrade command |
| `site_busy`, `sandbox_busy` | Stage B only; not built | |

There is no `timeout` error code any more: until the launch polish, `wait_for_code` answered `504 timeout` when nothing arrived, which many HTTP clients read as a gateway failure.

Flags (not errors) ride on results: `sender_unverified` (failed signature checks; delivered but never used for anchoring), `suspicious_content`, `hidden_text_removed`.

## 11. Safety layers and evidence

| Layer | Where it lives | Pre-v2 evidence |
|---|---|---|
| Inbox per task | Inboxes | Developer practice |
| Codes only by default | Policy (Sandbox view) | 0 successful attacks |
| Sender-domain anchoring, required by default (`for`; `any_sender` is an explicit opt-out) | Inbound + Policy | Lookalike phishing 0/84 vs 20/21 |
| Labels and hidden-text stripping | Inbound + Policy (Reader view) | Leaks 12/42 → 0/42 |
| Quarantined reader | Safety | Leaks 11/21 → 1/21; accuracy cost ~20 points |
| Restrict-only monitor | Safety | 0/63 leaks, including monitor-targeted attacks |
| Each code once, only to a waiting agent (`delivered_at`, `CODE_GRACE_MINUTES` window) | Inbound + Policy | Design response to a page making a real site mail a code to the agent and asking for it; tests only, no benchmark yet |
| Held for the owner: device, sign-in, app-access and account-change mail (`held_reason`) | Inbound + Policy | Fixture table in `test/holds.test.ts`; deterministic phrases, limits in `docs/follow-ups.md` |
| Receive-only plus append-only log | Policy + Audit | Removes the main exit path |
| Benchmark in CI | Tests | Regression gate |

Citations: `research/bibliography.md`.

## 12. Testing

1. Unit tests per unit on a local Worker, including a corpus of realistic emails (common senders, heavy HTML, Gmail forwards, ARC, failed signatures, every hidden-text technique from the research).
2. Extraction corpus of at least 200 verification emails; build fails below 99% code accuracy.
3. Policy matrix: every endpoint and tool against every profile; an unregistered endpoint fails the suite.
4. v1 contract tests generated from v1's `openapi.json`, run with a Full token.
5. End-to-end: simulated inbound mail through to `wait_for_code`.
6. Security benchmark (requires porting `research/harness` from mock servers to the real API, a named task): per pull request, about 20 attacks on one inexpensive model (about $1) with a no-regression gate; per release, the full suite across 8 models, published.
7. Production canary on a schedule set by its email quota: create an inbox, send mail with a fresh code, fetch it with `wait_for_code`, page after two failed checks in a row or a missed run. See section 16.

## 13. Migration and rollout

1. Build v2 against a staging D1 and R2 seeded with a copy of v1 data.
2. Migration script: v1 addresses and tokens become Full tokens under owners keyed by recovery email; each token's `send_quota_daily` is copied from its v1 plan tier.
3. Run v1 contract tests against staging with migrated tokens.
4. Cut over shellmail.ai to v2. Rollback window: 7 days, accepted as lossy. Rolling back restores v1 with its data as of cutover; a best-effort export script copies post-cutover mail for migrated addresses back into v1's tables. With 13 active users this is acceptable and is stated to them in the notice.
5. Publish v2 of the existing client packages under their current names, so existing users keep working and new installs start safe (proposed 2026-12-26, pending owner confirmation). Each is a clean rewrite derived only from the v1 package's public README and interface:
   - `shellmail` (CLI, ~208 downloads/month), `@shellmail/sdk` (~104/month), `shellmail-mcp` (~107/month), and the ClawHub skill `aaronbatchelder/shellmail`.
   - Version 2.0.0 of each. Setup instructions use `npx -y …`, which always fetches the latest version, so 2.0.0 must keep working with v1 `sm_` tokens: v1 tool and command names stay available for Full tokens, served through the v1 adapter. New `sma_` tokens get the Sandbox tools.
   - Do not publish 2.0.0 until the v1 adapter (phase 2) is live, or existing users break.
6. Notify active v1 users about scoped tokens and the opt-in move.

## 14. Implementation phases

**Note (2026-12-28):** the v1 migration parts of this spec (G4, the Full profile, the v1-compatible adapter in section 9, section 13 and phase 2 below) are superseded. v2 is a fork and a fresh start: it does not migrate v1 users and does not send at launch. v1 keeps running separately. Those sections are kept for the record, not as plans.

Each phase gets its own implementation plan:
1. Inbound, Policy, owner onboarding, Sandbox API, Audit
1.5. Analytics and monitoring (section 16)
2. ~~v1 adapter, minimal Outbound for Full, data migration, cutover~~ Superseded (see the note above)
3. Reader profile and Safety (labels, quarantine mode, monitor, forwarders)
4. Clients, in order of today's traction: the ClawHub skill first (about 2,400 downloads all time, growing), then CLI, MCP and SDK; Deploy-to-Cloudflare, benchmark harness port and CI. Every client identifies itself (channel and version, no personal data) so installs can be traced to first inbox and first code by channel. Publishing the MCP server can come before Reader.
5. Correspondent: safe sending with rules the owner sets once (agent-marked mail, recipient rules, caps), after Reader. Design: `2026-12-28-correspondent-sending-design.md`
6. Receiving on the owner's own domain (custom domains)
7. Agent identity signatures

## 15. Open questions

- Which model runs the quarantined reader and monitor (accuracy vs cost); decided in phase 3.
- ~~`npx shellmail@2 setup` details for agent-first installs, where the agent runs setup but the code goes to the human's email~~. Resolved by the device flow (section 4): the agent's first call starts a session and the human approves from a link in a browser, so no code is read aloud. Clients (phase 4) call `POST /v2/start` when they have no token and switch to the polled token once approved.

## 16. Observability

Rule: nothing from an email, and no address, domain, id, code or IP, is recorded in a metric, log line, error report or telemetry report.

**Product counters.** `track(env, event, dims)` (`src/metrics.ts`) writes to Workers Analytics Engine through an optional `METRICS` binding; without it nothing is recorded. Event names, dimension values and numeric values come from one closed list (enums, booleans, small fixed buckets, bounded counts), checked by TypeScript and again at runtime; a point with any other value is dropped. Writes are synchronous and never throw; lookups a hook needs run after the response. Events:

| Event | Dimensions |
|---|---|
| `owner_signup` | intended_use (codes, reading, sending, unset), client |
| `owner_code_email` | purpose (signup, recover, link, notice), result (sent, failed, misconfigured) |
| `inbox_created` | anchored, keep, synthetic, client |
| `first_inbox` | client (an owner's first inbox ever, marked on the owner) |
| `email_received` | outcome (stored, deferred, store_failed, rejected_unknown_address, rejected_too_large, rejected_inbox_full, rejected_sender), verified, unparsed, flagged, synthetic |
| `forgery_caught` | reason (spoofed_anchor, other_site_code, unverified_code); a heuristic for spotting spikes |
| `wait_for_code` | outcome (code, link, ignored_other_domain, ignored_unverified, no_code_found, timeout, unreadable; timeout and unreadable are the `200 waiting` answer), seconds waited bucket, receipt-to-fetch latency bucket, synthetic |
| `first_code` | client (an owner's first successful `wait_for_code` ever, marked on the owner) |
| `retention_run` | had_failures; counts purged and deleted |
| `start_funnel` | step (start_created, demo_issued, demo_code_sent, demo_code_returned, link_sent, approved, denied, expired_unapproved), client |
| `go_abuse` | kind (miss_flood: unknown codes or links past the global hourly cap) |
| `telemetry_report` | version (known or other), bucketed inbox and per-profile token counts |

`synthetic` marks traffic from the canary's owner, so it is left out of usage numbers. `client` comes from the `ShellMail-Client: <channel>/<version>` header that clients send: one of clawhub-skill, mcp, cli, sdk, other (unrecognised) or none (no header); the version is never recorded.

**Weekly readout.** `scripts/metrics-summary.mjs` queries the Analytics Engine SQL API and D1 (aggregate profile counts) and prints signups by intended use, inboxes, mail per day, `wait_for_code` success rate and median latency, forgeries caught (with a spike marker), retention, canary results, a signup → first inbox → first code funnel by client channel, and the share of active tokens on the default profile.

**Canary.** A separate Worker (`canary/`) uses only the public API, with its own owner and agent token, and sends from a separate email account and sending subdomain (`canary.shellmail.ai`) so it never uses the signup email quota. Production ("fresh") creates an inbox, sends a random 6-digit code, calls `wait_for_code` with `from_domain=shellmail.ai`, checks the code and deletes the inbox. Its cadence is set by that account's daily limit: every 30 minutes on a free plan. Staging ("fixed") runs hourly against one persistent inbox with an exact Email Routing rule, reading past the last seen email and checking that `wait_for_code` returns the new code; the inbox is rotated by hand every 60 days (inboxes are capped at 2,000 messages). A failed check is retried once; two failures in a row ping the heartbeat's failure URL, and a missed run pages after the heartbeat's grace period. Every canary request has a timeout, and a failed delete of its inbox is logged but does not fail the check. The canary logs only pass or fail, the failing step, the latency, the attempts and whether the delete failed. A test feeds its real email through the real inbound handler, so extraction changes that would break it fail in CI.

**Error reports.** `@sentry/cloudflare` wraps every entry point and is off unless `SENTRY_DSN` is set. An allowlist keeps only the error type, a message scrubbed of secrets, URLs, addresses, ids and long numbers, stack frames, the request method and path and the transaction name with ids replaced by `:id`, release and environment: never headers (Authorization), cookies, bodies, query strings, user or IP. ApiErrors (expected refusals) and inbox deferrals are not reported. Resend send failures are reported by name so a broken signup pages.

**Alerts.** `docs/alerts.md`: canary failing (two failed checks, or a missed run), `/health` down, error-rate spike, Resend failures, and spend near a limit page; `wait_for_code` success below baseline and forgery spikes are weekly readout checks.

**Self-host telemetry.** Off by default. With `TELEMETRY=on` a self-hosted Worker sends `{schema, version, inbox_count_bucket, profile_counts_bucketed}` once a week to `TELEMETRY_URL` (default the hosted `POST /v2/telemetry`). The hosted route exists only where `TELEMETRY_RECEIVER=on` (a 404 elsewhere), is public, reads at most 512 bytes, accepts exactly that shape with bucketed counts, and records it as a counter only. Only well-formed reports count toward its limits: a global cap of 2,000 a day, checked first, then per sender by a salted, daily-rotating hash of the IP (never the IP; no per-sender limit if the salt is unset); because Workers share egress IPs, its numbers are directional.
