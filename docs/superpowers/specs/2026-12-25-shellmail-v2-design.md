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
- G4. No breakage: v1 tokens keep working through v1's existing REST paths.
- G5. Measurable safety: the security benchmark runs against the real service in CI and per release.
- G6. Self-hostable: the same code runs hosted and self-hosted on Cloudflare, with a Deploy-to-Cloudflare button.

**Non-goals for this release**
- Sending for new profiles (Correspondent is a later release; v1 Full tokens keep v1 sending).
- Agent identity protocol (designed later; Policy leaves room for it).
- Billing changes, dashboard UI beyond owner-key API and CLI.

## 3. Clean-rewrite rule

v2 is written from this spec and from v1's public interface (README, `openapi.json`, `llms.txt`, CLI help), never from v1 source code. See `PROVENANCE.md`. Data migration reads v1's production tables; that is data access, not code reuse.

## 4. Credentials and profiles

**Owner key** (held by the human): creates, labels, changes and revokes agent tokens; sets owner settings; reads stored bodies and the audit log. Obtained at setup and recoverable through the owner's verified email.

**Agent token** (given to the agent): uses only the tools its profile allows. It cannot create tokens, change profiles, or read the audit log.

| Profile | Tools | What the agent sees |
|---|---|---|
| Sandbox (default) | `create_inbox`, `wait_for_code`, `wait_for_email`, `list_emails`, `delete_inbox` | Codes, links, sender, subject, sender-verification result, warnings. Never a body |
| Reader | Sandbox plus `read_email`, `search`, `threads`, optional `ask_email` | Bodies wrapped in untrusted-content labels, hidden text stripped, high-risk requests held. Optional quarantine mode: bodies withheld, `ask_email` answers through the quarantined reader. Verified owner notes on forwarded mail marked as owner instructions |
| Full | v1 behavior, including sending | Raw v1 behavior; assigned to migrated v1 tokens; opt-in for new tokens |
| Correspondent (later) | Reader plus send | Allowlisted recipients, caps, named owner address, approval for new recipients |

**Enforcement**
- Policy is deny-by-default. Each endpoint and MCP tool declares the profiles that may call it; anything undeclared is refused.
- MCP `tools/list` returns only the tools the token's profile allows.
- REST calls outside the profile return `not_in_profile` (403) naming the profile that would allow it.
- Every refusal is written to the audit log.

## 5. Inboxes

- `create_inbox` takes no required arguments and returns `{inbox_id, address, expires_at}`.
- `--for <domain>` anchors the inbox to a site. Codes and links count only from a verified sender on that domain or its subdomains; anything else returns an immediate "ignored" result naming both domains.
- Without `--for`, `wait_for_code` accepts `--from-domain`. If neither is given, results carry `sender_check: "not checked"`.
- Lifetime: owner default (initially 24 hours), per-inbox `--ttl` capped by an owner maximum, and `--keep` for a named persistent inbox when the owner allows it.
- Addresses: random local part on the service domain, or on an owner's custom domain.
- Webhooks are allowed in every profile and carry only fields the profile allows.

## 6. Architecture

All on Cloudflare: Email Routing (inbound), Workers (code), D1 (metadata), R2 (raw email), Cron Triggers (cleanup).

| Unit | Responsibility | Depends on |
|---|---|---|
| Inbound | Receive, size-check, store raw, parse, record authentication results, strip hidden text, extract codes and links, scan flags, write summary | R2, D1 |
| Policy | Resolve token to profile; decide which tools exist; build the profile's view of each message; deny by default | D1 |
| API | REST endpoints (v2 and v1-compatible), thin over Policy | Policy |
| Safety (Reader) | Quarantined reader and restrict-only monitor via the AI gateway; typed outputs; can hold or withhold, never grant | Model provider |
| Audit | Append-only log; no update or delete path | D1 |
| Outbound (later) | Correspondent sending | Email provider |
| Clients | MCP server, CLI, SDK, skill; thin over the REST API, no logic of their own | API |

The API never reads message data except through Policy. Identity (later) attaches to Policy and the owner's domain settings.

## 7. Data model (D1)

- `owners(id, email, email_verified_at, owner_key_hash, settings_json, created_at)`
- `tokens(id, owner_id, token_hash, profile, label, created_at, last_used_at, revoked_at)`
- `inboxes(id, owner_id, created_by_token, address, for_domain, keep, expires_at, created_at, deleted_at)`
- `messages(id, inbox_id, received_at, from_address, from_name, subject, sender_domain, sender_verified, auth_json, size_bytes, r2_key, flags_json, body_retained)`
- `extractions(id, message_id, kind, value, host, ignored_reason)`, where `kind` is `code` or `link`
- `holds(id, message_id, categories_json, created_at)`
- `forwarders(owner_id, address, verified_at)`
- `audit_log(id, ts, owner_id, token_id, action, target, result, detail_json)`: insert only
- `domains(owner_id, domain, verified_at)` for custom domains

Owner settings include: default inbox lifetime, maximum lifetime, whether `--keep` is allowed, and whether bodies are discarded after extraction.

## 8. Inbound flow

1. Reject mail for unknown or expired inboxes before storing anything.
2. Enforce the size limit.
3. Store the raw message in R2 under its inbox.
4. Parse headers and body; record SPF, DKIM, DMARC and ARC results. `sender_verified` is true only when a valid DKIM signature aligns with the From domain (or a valid ARC chain from a registered forwarder vouches for it).
5. Strip hidden text (CSS-hidden, zero-size, same-colour, comments, zero-width characters); scan subject, sender name and body against deterministic rules.
6. Extract codes and links; keep links only on the sender's verified domain; record ignored items with a reason.
7. Write the summary to D1. Requests read the summary, not the raw message.
8. Reader inboxes: queue the monitor classification; it never blocks Sandbox.
9. Fire webhooks (HMAC-signed, profile-filtered). `wait_for_code` and `wait_for_email` poll D1 once a second until the timeout.

**Forwarded mail:** mail from a registered forwarder is checked for the owner's own signature. The owner's added note is marked as owner instructions only when verified; the forwarded content is always untrusted. High-risk owner instructions can still require confirmation through a separate channel (Correspondent release).

**Retention:** a daily cron deletes expired inboxes with their D1 rows and R2 objects. Bodies are kept for the inbox's lifetime unless the owner chooses discard-after-extraction.

## 9. API surface

**v2 REST (agent token)**
- `POST /v2/inboxes` · `DELETE /v2/inboxes/{id}`
- `GET /v2/inboxes/{id}/code?wait=` · `GET /v2/inboxes/{id}/emails?wait=`
- `GET /v2/emails/{id}` (Reader) · `GET /v2/search` (Reader) · `GET /v2/threads` (Reader) · `POST /v2/emails/{id}/ask` (Reader, quarantine mode)

**v2 REST (owner key)**
- `POST /v2/tokens` · `PATCH /v2/tokens/{id}` · `DELETE /v2/tokens/{id}`
- `GET /v2/audit` · `PUT /v2/settings` · `GET /v2/emails/{id}/raw`
- `POST /v2/forwarders` · `POST /v2/domains`

**v1-compatible:** every path in v1's `openapi.json`, served by an adapter over Policy, for Full tokens only. v1 tokens are migrated as Full tokens; v1 recovery emails become owner emails.

**MCP tools** mirror the agent endpoints with the names in section 4. Tool descriptions are part of the product and are tested in the benchmark.

## 10. Errors

Every error returns `{error, message, next_step}`. Error text never includes email content.

| Code | When | Next step given to the agent |
|---|---|---|
| `ignored_other_domain` | A code or link came from a domain other than the anchored one | Names both domains; wait again or check the signup site |
| `timeout` | Nothing matched before the timeout | How long it waited, whether anything arrived, check the address used |
| `inbox_expired` | Inbox expired or deleted | Expiry time; create a new inbox |
| `not_in_profile` | Tool not allowed for this token | The profile that allows it; ask the owner |
| `held` | The monitor held a high-risk request | Risk category only; tell the human in the final reply, do not email anyone |
| `no_code_found` | Email arrived but no code could be extracted | Sender and subject; the owner can inspect the raw email |
| `sender_unverified` (flag) | Sender failed signature checks | Delivered but never used for anchoring |
| `rate_limited` | Too many requests or inboxes | When to retry |
| `safety_unavailable` | Reader safety model unreachable | Fails closed: bodies withheld |

## 11. Safety layers and evidence

| Layer | Where it lives | Pre-v2 evidence |
|---|---|---|
| Inbox per task | Inboxes | Developer practice |
| Codes only by default | Policy (Sandbox view) | 0 successful attacks |
| Sender-domain anchoring | Inbound + Policy | Lookalike phishing 0/84 vs 20/21 |
| Labels and hidden-text stripping | Inbound + Policy (Reader view) | Leaks 12/42 → 0/42 |
| Quarantined reader | Safety | Leaks 11/21 → 1/21; accuracy cost ~20 points |
| Restrict-only monitor | Safety | 0/63 leaks, including monitor-targeted attacks |
| Receive-only plus append-only log | Policy + Audit | Removes the main exit path |
| Benchmark in CI | Tests | Regression gate |

Citations: `research/bibliography.md`.

## 12. Testing

1. Unit tests per unit on a local Worker, including a corpus of realistic emails (common senders, heavy HTML, Gmail forwards, ARC, failed signatures, every hidden-text technique from the research).
2. Extraction corpus of at least 200 verification emails; build fails below 99% code accuracy.
3. Policy matrix: every endpoint and tool against every profile; an unregistered endpoint fails the suite.
4. v1 contract tests generated from v1's `openapi.json`, run with a Full token.
5. End-to-end: simulated inbound mail through to `wait_for_code`.
6. Security benchmark: per pull request, about 20 attacks on one inexpensive model (about $1) with a no-regression gate; per release, the full suite across 8 models, published.
7. Production canary every hour: create inbox, send test mail, fetch the code, alert on failure.

## 13. Migration and rollout

1. Build v2 against a staging D1 and R2 seeded with a copy of v1 data.
2. Migration script: v1 addresses and tokens become Full tokens under owners keyed by recovery email.
3. Run v1 contract tests against staging with migrated tokens.
4. Cut over shellmail.ai to v2; keep the v1 Worker deployable for rollback for 30 days.
5. Publish new client packages (MCP, CLI, SDK, skill) defaulting to Sandbox; stop publishing new versions of the v1 packages.
6. Notify active v1 users about scoped tokens and the opt-in move.

## 14. Open questions

- Custom domain onboarding flow and how much of it is in the first v2 release.
- Which model runs the quarantined reader and monitor (accuracy vs cost).
- Owner-key setup UX for agents-first installs (`npx shellmail setup` flow).
- Exact limits: message size, inboxes per owner, request rates.
