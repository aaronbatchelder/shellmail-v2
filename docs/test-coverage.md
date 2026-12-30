# Test coverage of documented promises

Every protection ShellMail documents, and the tests that check it. The promises come from the
[README](../README.md) safety table, the [API reference](api.md), [Privacy and telemetry](privacy.md) and the
threat model (`docs/threat-model.md` on `main`).

Status: **covered** means a test checks both the allowed case and the refused case. **Before** is the state
before `test/doc-promises.test.ts` and `clients/mcp/test/no-secrets.test.ts` were added.

Test files are under `test/` unless they start with `clients/` or `scripts/`.

## Senders and what counts as verified

| Promise | Tests | Before | Now |
|---|---|---|---|
| Only a DKIM pass aligned with the From site verifies a sender; SPF alone never does | `auth-results.test.ts` (sender verification from raw mail, DKIM signing domains), `auth-results-signature.test.ts` (signature pinning), `forgery.test.ts` | covered | covered |
| Only the topmost `Authentication-Results` from the trusted server is read; text injected into it is not believed | `auth-results.test.ts` (readAuthResults, text injected into the trusted header) | covered | covered |
| DMARC counts only when nothing in the header could hide sender text | `auth-results.test.ts` (accepts DMARC alone only when no comment or quoted string could hide later text), `auth-results-signature.test.ts` (DMARC without DKIM) | covered | covered |
| Replayed mail: the signature must cover `To` and name this inbox; `l=`, expired `x=` and repeated headers are unverified | `auth-results-signature.test.ts` (replay binding, body length limit, signature expiry, repeated headers, Microsoft-shaped signatures), `signature-handler.test.ts` | covered | covered |
| A subject the signature does not cover is not stored, shown or searched | `signature-handler.test.ts` (unsigned subject), `auth-results-signature.test.ts` (says when the subject is not covered) | covered | covered |
| Malformed headers make mail unverified | `header-smuggling.test.ts`, `signature-handler.test.ts` (smuggled headers) | covered | covered |
| Codes and links count only from the inbox's site (registrable domain, Public Suffix List); lookalikes are refused | `wait-for-code.test.ts`, `emails.test.ts`, `lib.test.ts` (domains, public suffix list), `policy-matrix.test.ts` (safety regressions) | covered | covered |
| A bare public suffix is refused as a site | `inboxes.test.ts` (refuses a `for` that does not name one site), `wait-for-code.test.ts` (rejects from_domain), `emails.test.ts` | covered | covered |
| `for` is required; `any_sender` is an explicit opt-out and says `not checked` | `for-required.test.ts`, `launch-review.test.ts` (any_sender as stored) | covered | covered |

## What the agent receives

| Promise | Tests | Before | Now |
|---|---|---|---|
| No email body in any agent response; only the owner's raw download has one | `policy-matrix.test.ts` (returns an email body in no response except the owner's raw download), `emails.test.ts` | covered | covered |
| Message views carry only the documented fields (Sandbox view, withheld view, found answer, 409 warnings) | `doc-promises.test.ts` (agent-facing message views carry only the documented fields), `emails.test.ts` (shows only ids, domain, flags and a reason for untrusted mail) | partly | covered |
| Subject only from verified, signed mail, at most 120 characters; never on withheld or unrequested mail | `emails.test.ts` (caps the subject), `wait-for-code.test.ts`, `launch-review.test.ts` (withheld mail never shows its subject) | covered | covered |
| Withheld mail shows only its id, time, registrable sender domain, flags and reason | `emails.test.ts`, `sender-site.test.ts`, `wait-for-code.test.ts` (names an ignored sender by registrable domain only) | covered | covered |
| Hidden text, decoy numbers and unparsable HTML yield nothing | `hidden-text.test.ts`, `hidden-leaks.test.ts`, `extract.test.ts`, `inbound.test.ts` (extracts nothing when the HTML can't be parsed), `policy-matrix.test.ts` | covered | covered |
| Links only on the sender's own site; userinfo, IP hosts, odd ports and boilerplate links dropped | `extract.test.ts` (extractLinks), `extract.emails.test.ts` (hostile URLs), `action-links.test.ts` | covered | covered |
| `suspicious_content` and `hidden_text_removed` flags warn the agent | `extract.test.ts` (scanFlags), `flags-blocks.test.ts` | covered | covered |
| Each code is handed over once; older codes are superseded | `deliver-once.test.ts` (each code is handed over once), `launch-review.test.ts` (delivery order) | covered | covered |
| Only mail that arrived while waiting, or within `CODE_GRACE_MINUTES` of creation or the last wait | `deliver-once.test.ts` (only to an agent that is waiting) | covered | covered |
| list_emails and wait_for_email cannot get around the once-only rule | `deliver-once.test.ts` (list_emails and wait_for_email are no way around it) | covered | covered |
| `retry_key` replays the same answer for 10 seconds, to the same token only, storing no code | `retry-key.test.ts` | covered | covered |
| Security and sign-in mail is held: its codes and links never reach the agent, by any call | `holds.test.ts` (holdReason, held mail), `launch-review.test.ts` (held_for_owner) | covered | covered |
| The owner sees held mail (newest 20 per inbox, with a count) and can download it | `holds.test.ts` (is shown to the owner, who can download it), `doc-promises.test.ts` (the owner sees the newest 20 held emails per inbox) | partly | covered |
| Owners get at most one held-mail digest a day, with no codes or subjects | `held-digest.test.ts` | covered | covered |
| Every agent-facing error says what to do next and carries no email content | `next-steps.test.ts`, `policy-matrix.test.ts` (safety regressions) | covered | covered |

## What the agent can do

| Promise | Tests | Before | Now |
|---|---|---|---|
| Deny by default: every route has a rule; wrong credential, profile or tier is refused | `app.test.ts`, `policy.test.ts`, `policy-matrix.test.ts` (policy matrix) | covered | covered |
| No send, reply or forward for agents | `doc-promises.test.ts` (an agent cannot send, reply or forward), `policy-matrix.test.ts` (has a row for every policy rule, and no others) | partly | covered |
| A token sees only its own (or assigned) inboxes; others answer 404 | `inboxes.test.ts` (list and delete), `policy-matrix.test.ts` | covered | covered |
| Other owners' rows are never shown or changed | `owner-admin.test.ts` (owner isolation), `policy-matrix.test.ts` | covered | covered |
| The owner key never reaches an agent, on any route | `doc-promises.test.ts` (the owner key never reaches an agent), `go.test.ts`, `start.test.ts` (never returns an owner key) | partly | covered |
| Unapproved tokens use only the demo routes and stop at 72 hours | `unclaimed.test.ts`, `policy.test.ts`, `review-regressions.test.ts` (M-1) | covered | covered |
| `GET /v2/me` names the approval link only while the session can still be approved | `me.test.ts`, `doc-promises.test.ts` (GET /v2/me gives an unapproved token its approval link only while the session can be approved) | partly | covered |
| Demo inboxes accept only the demo sender, 3 messages of 64 KB, and never a real site's code | `demo.test.ts` | covered | covered |
| Addresses are random, never a role name, never reused | `inbox-caps.test.ts` (addresses), `inboxes.test.ts` | covered | covered |

## Caps and rate limits

| Promise | Tests | Before | Now |
|---|---|---|---|
| 2 inboxes per site per owner in 30 days, deleted ones included | `inbox-caps.test.ts` (per-site cap) | covered | covered |
| 10 live inboxes per owner (at most 500 when raised) | `inbox-caps.test.ts` (live-inbox cap), `inboxes.test.ts` | covered | covered |
| Refusals come in the order: opted out, site cap, probation, live cap | `doc-promises.test.ts` (create_inbox names the caps in the documented order) | not covered | covered |
| `POST /v2/inboxes`: 60 an hour per token | `doc-promises.test.ts` (POST /v2/inboxes is limited to 60 an hour per token) | not covered | covered |
| An agent added to an existing account: 3 live inboxes for 24 hours | `review-regressions.test.ts` (I-5), `me.test.ts`, `doc-promises.test.ts` (holds at most 3 live inboxes for 24 hours) | partly | covered |
| `POST /v2/start`: 10 an hour, 20 a day per network, 30 a day per wider network, service-wide cap | `start.test.ts` (POST /v2/start limits), `review-regressions.test.ts` (I-4) | covered | covered |
| Poll: 120 a minute per session, long-polls not counted | `start.test.ts`, `review-regressions.test.ts` (M-6) | covered | covered |
| Owner mail: 5 an hour and 10 a day per address, per-network limits, service-wide daily budget | `signup-gate.test.ts`, `owners-security.test.ts` (rate limits), `go.test.ts` | covered | covered |
| Owner verify: 30 an hour per network, 5 guesses per code | `owners-security.test.ts`, `signup-gate.test.ts` (IP buckets), `owners.test.ts` | covered | covered |
| Approval pages: 10 tries a day per code, 30 unknown codes an hour per network | `go.test.ts` | covered | covered |
| Tokens: 20 an hour, 50 live per owner | `signup-gate.test.ts` (POST /v2/tokens limits) | covered | covered |
| Opt-out checks: 10 an hour per requester, 20 per site, 500 in all | `site-optout.test.ts` (POST /v2/optout), `doc-promises.test.ts` (POST /v2/optout is limited to 500 checks an hour in all) | partly | covered |
| Inbound: 10 MB, 2,000 held, 300 verified an hour, unverified deferred past 100 and refused past 500 | `inbound.test.ts` (inbound rejection, per-inbox caps) | covered | covered |
| Unknown, expired and deleted addresses are refused before anything is stored | `inbound.test.ts` (rejects mail for an unknown, expired or deleted address without reading it) | covered | covered |
| Long polls wait at most 50 seconds | `lib.test.ts` (clamps wait seconds), `wait-for-code.test.ts` (polling budget), `start.test.ts` | covered | covered |

## The approval flow

| Promise | Tests | Before | Now |
|---|---|---|---|
| The email is typed by the human, never prefilled; the agent cannot supply it | `start.test.ts` (ignores an email from the agent), `review-regressions.test.ts` (I-2) | covered | covered |
| Turnstile on `/go`, failing closed without keys on a real mailer; answers must match the page | `go.test.ts`, `review-regressions.test.ts` (M-2) | covered | covered |
| Only a POST decides; opening a link approves nothing | `go.test.ts` (a GET alone approves nothing) | covered | covered |
| Another browser must pass Turnstile again to approve | `review-regressions.test.ts` (I-2) | covered | covered |
| A sign-in link is valid for 24 hours, then opens and decides nothing | `doc-promises.test.ts` (a sign-in link from /go is valid for 24 hours) | not covered | covered |
| Once a link went to one email, the session refuses any other | `go.test.ts`, `review-regressions.test.ts` (I-1) | covered | covered |
| Existing account: warning, typed code, notice email with a POST-only revoke | `review-regressions.test.ts` (I-5) | covered | covered |
| Deny revokes the token at once | `go.test.ts` (deny revokes the token) | covered | covered |
| Reserved and ShellMail domains are refused as owner emails | `signup-gate.test.ts` (reserved owner emails), `demo.test.ts` | covered | covered |
| Turnstile on `POST /v2/owners` and `/v2/owners/recover` and their `/signup` and `/recover` pages, failing closed without keys on a real mailer; no limit or budget spent without a passing token | `owners-turnstile.test.ts` | not covered | covered |
| Signup and recovery answer the same whether or not the account exists | `owners.test.ts`, `owners-security.test.ts`, `signup-gate.test.ts` | covered | covered |
| HTML pages escape every value they show | `go.test.ts` (escapes what was typed), `trust-pages.test.ts` (escapes config), `doc-promises.test.ts` (HTML pages escape every value they show) | partly | covered |
| HTML pages send no-store, no-referrer and a strict CSP | `go.test.ts` (sends safe headers) | covered | covered |

## Sites and owners

| Promise | Tests | Before | Now |
|---|---|---|---|
| A site can opt out with a well-known file; inboxes for it are then refused | `site-optout.test.ts` | covered | covered |
| The opt-out check fetches only https on the site, public addresses only, bounded in size, redirects and time | `site-optout.test.ts` (checkWellKnown, isPublicIp) | covered | covered |
| `any_sender` inboxes never hand over an opted-out site's mail | `site-optout.test.ts` (any_sender inboxes and opted-out senders) | covered | covered |
| "Site may refuse ShellMail" warning needs 10 owners and 80% without mail | `site-signal.test.ts` | covered | covered |
| A blocked owner can use no key or token and is sent nothing | `owner-block.test.ts`, `scripts/abuse-scripts.test.mjs` | covered | covered |
| Block records go to an admin log the owner's retention does not touch | `owner-block.test.ts` (the admin log) | covered | covered |
| Revoking a token gives its keep inboxes 7 days | `owner-admin.test.ts` (revoking a token) | covered | covered |
| Recovery issues a new owner key and the old one stops working | `owner-admin.test.ts`, `owners.test.ts` | covered | covered |

## Privacy and retention

| Promise | Tests | Before | Now |
|---|---|---|---|
| Inboxes expire (24 hours by default) and are purged with their mail; keep inboxes stay | `retention.test.ts`, `inboxes.test.ts` | covered | covered |
| The owner's raw download works only while the inbox is live: expired (before the hourly purge) or deleted is the same 404 as an unknown id | `emails.test.ts` (owner raw email) | not covered | covered |
| `discard_bodies` and demo inboxes store no raw mail | `inbound.test.ts` (never writes the body to R2 when the owner discards bodies), `emails.test.ts` (explains when the body was discarded), `demo.test.ts` | covered | covered |
| Audit log: 90 days by default, 1 to 3,650; never email content | `retention.test.ts`, `owner-admin.test.ts`, `policy-matrix.test.ts` (writes no attacker-controlled string to the audit log), `inbound.test.ts` | covered | covered |
| Rate-limit keys deleted after 25 hours, and keyed so no IP or email is stored | `retention.test.ts` (keeps rate events long enough), `signup-gate.test.ts`, `start.test.ts` | covered | covered |
| Owner codes expire in 15 minutes; codes and links are deleted when used or expired | `owners-security.test.ts` (codes), `retention.test.ts`, `doc-promises.test.ts` (owner codes and sign-in links are deleted once used) | partly | covered |
| Sessions: 72 hours, or 7 days after approval; unapproved owners purged with everything they made | `unclaimed.test.ts`, `next-steps.test.ts` | covered | covered |
| Sessions store no raw IP | `start.test.ts` (keys rate events by HMAC digests), `doc-promises.test.ts` (a first-run session stores no raw IP) | partly | covered |
| Secrets are stored as hashes only | `owners-security.test.ts`, `owner-admin.test.ts` (token list output), `doc-promises.test.ts` (secrets are stored as hashes only) | partly | covered |
| Only the channel of `ShellMail-Client` is kept, except on a first-run session | `metrics-sweep.test.ts`, `start.test.ts`, `doc-promises.test.ts` (the ShellMail-Client header: only its channel is kept) | partly | covered |
| Worker logs carry ids, domains, counts and error names only | `inbound.test.ts`, `retention.test.ts`, `doc-promises.test.ts` (Worker logs carry ids, domains, counts and error names only) | partly | covered |
| Error reports drop headers, bodies, query strings, IPs and secrets | `sentry.test.ts`, `sentry-entry.test.ts` | covered | covered |
| Usage counters use fixed categories, never content | `metrics.test.ts`, `metrics-sweep.test.ts` | covered | covered |
| Per-site mail counts keep three numbers only, deleted after 31 days | `site-signal.test.ts` | covered | covered |
| Self-hosted telemetry is off by default and sends bucketed counts only; the receiver keeps no IP | `telemetry-send.test.ts`, `telemetry-route.test.ts` | covered | covered |

## The MCP client

| Promise | Tests | Before | Now |
|---|---|---|---|
| No tool result carries the agent token or session secret, in any first-run state | `clients/mcp/test/first-run.test.ts`, `clients/mcp/test/no-secrets.test.ts` | partly | covered |
| Tool results add nothing of the email to what the server returned; no tool reads a raw body | `clients/mcp/test/no-secrets.test.ts` (tool results add nothing of the email) | not covered | covered |
| The token is stored in a 0600 file in a 0700 folder; `SHELLMAIL_TOKEN` is never written | `clients/mcp/test/first-run.test.ts` (token sources) | covered | covered |
| No tool takes a token, URL or profile; requests identify only the client channel and version | `clients/mcp/test/tools.test.ts` | covered | covered |
| Waits above 50 seconds are refused before calling the API | `clients/mcp/test/tools.test.ts` | covered | covered |

## Totals

| | Before | Now |
|---|---|---|
| Covered | 69 | 87 |
| Partly covered | 14 | 0 |
| Not covered | 4 | 0 |
| **Promises** | **87** | **87** |

No promise in this list was found to be unmet by the code.

## Where the docs and the code differ

None of these is a missing protection; they are places where the wording is broader or narrower than the code.

- `docs/threat-model.md` is on `main` only. It predates the held-mail rules, once-only delivery and the
  per-owner inbox caps on this branch, and lists some of them as planned. It should be updated when this stack
  merges.
- `docs/privacy.md`, *First-run sessions*, lists what a session keeps but leaves out the `<channel>/<version>`
  client string, which `docs/api.md` and the threat model say is kept on the session and on the owner it
  creates. *Client header* says the version is never kept; that holds for every request except `POST /v2/start`.
- `docs/privacy.md` says rate-limit keys are HMACs. Keys built from an IP or an email are; keys for
  per-token, per-session and service-wide counters use internal ids or a fixed name, and hold no personal data.
- `docs/api.md`, *Sender checks*, and the README speak of DKIM only. The code also accepts a DMARC pass when the
  header carries nothing that could hide sender text, as the threat model describes.
- `docs/api.md` says withheld mail is shown "beyond its id, its sender's registrable domain and the reason";
  the withheld view also has `received_at`, `sender_verified` and `flags`, as *Message views* lists.
