# Correspondent: safe sending with rules you set once

Status: draft for review · 2026-12-28

Builds on: `2026-12-25-shellmail-v2-design.md` (the v2 spec) and `../plans/2026-12-28-phase-3-reader-safety.md` (Reader).

## 1. Summary

Today ShellMail has one profile, **Sandbox**. The agent gets verification codes and links from verified
senders, never an email body, and it cannot send. The next two releases add, in this order:

1. **Reader**: the agent may read mail, through labels, link and address removal, a restrict-only monitor
   and an optional quarantined reader (the phase 3 plan).
2. **Correspondent**: the agent may send mail, under a **policy its owner sets once** and the server
   enforces on every message.

This document designs Correspondent. Its core idea: **a human approves the agent once and sets its rules
once. After that the server enforces the rules, not human clicks.** The human hears only about exceptions.

## 2. Principles

**P1. Approve once, set rules once.** The human approves each agent once (the existing `/go/<code>` flow) and
picks its sending rules at the same moment, from a preset. There is no click per message and no click per
new recipient by default. Per-action approval does not scale to agents that send at machine speed.

**P2. The server enforces the policy.** Every send passes through Policy, the same deny-by-default unit that
decides Sandbox and Reader views. The agent can read a summary of its own policy but can never change it,
and no tool result ever contains the owner key.

**P3. Assume the agent is compromised.** Every rule is designed against an agent that has fully followed an
untrusted prompt and is now trying its best to do harm through ShellMail. The question for each rule is
"what can a hijacked agent do in a day, and how fast does the owner find out?" The answer should be small,
bounded and visible.

**P4. Exceptions only.** The owner hears about blocked sends, anomalies, caps hit, bounces and complaints,
through a daily digest, immediate notices for serious events and a review queue. An owner may opt in to
per-message review for specific rules (for example "hold anything to a new domain"), with an expiry. That is
a choice, never the default.

**P5. The agent has its own identity.** An agent's mail comes from the agent's own address and is clearly
marked as sent by an agent, operated by a named owner, the way a bot account on a code host is its own
account and not its owner's. It never sends as the owner.

**P6. Small, honest claims.** Recipient rules and caps are strong limits. Content checks are a backstop that
catches careless or common exfiltration, not a clever attacker. Section 11 says what each rule does not stop.

## 3. Release order and profiles

Sending becomes a capability attached to a token, not a separate tier. A token has:

- a **read level**: `sandbox` (codes and links only) or `reader` (Reader, labelled or quarantine mode);
- a **send policy**: off (the default for every token) or on, with rules.

"Correspondent" is the name for any token with sending on. A Sandbox token with sending on can, for example,
sign up for a service and then email its owner a status report; a Reader token with sending on can handle a
thread. Reader with sending on is the riskiest combination (section 9) and gets the strictest defaults.

The old "Full" profile (raw v1 behavior with sending) is not part of v2. v2 starts fresh with no migration and
no sending at launch. Correspondent is the only way a v2 token will ever send.

## 4. Agent identity

### The agent's address

- Sending is always from one persistent inbox (`keep`) assigned to the token, its **agent address**.
  Replies come back to it, so the agent can see them with its read level.
- The local part is owner-chosen plus a short random suffix (`research-bot-k3m5`), so nobody can squat or
  impersonate a role address. Role names (`postmaster`, `abuse`, `admin`, `support`, `billing`, `security`,
  `noreply` and similar) are refused.
- Agent mail goes out from a **dedicated sending domain** (`SEND_DOMAIN`) that is its own registrable domain.
  Blocklists and mailbox providers record reputation by registrable domain, so a subdomain of the sign-in
  domain would not keep agent mail from hurting human sign-in. Config validation refuses a `SEND_DOMAIN` whose
  registrable domain equals that of `DOMAIN`, of the `MAIL_FROM` address, or of `TRY_DOMAIN`, the same way
  `tryDomain()` in `src/start.ts` refuses a demo domain that shares `DOMAIN`'s registrable domain. Without a
  valid `SEND_DOMAIN`, sending is off. SPF, DKIM and DMARC are set up for it, and every message is
  DKIM-signed.
- **Replies come in on the sending domain.** Email Routing for `SEND_DOMAIN` delivers to the same Worker. Today
  `isDemoInbox()` in `src/start.ts` treats any inbox not on `DOMAIN` as a demo inbox, and the inbound handler
  rejects all demo mail not from `DEMO_FROM`, so replies to agent addresses would be refused. Before sending
  ships, inbound must tell the three domains apart: `DOMAIN` (normal inboxes), `TRY_DOMAIN` (demo inboxes
  only) and `SEND_DOMAIN` (agent addresses, handled as normal `keep` inboxes of a verified owner, with the
  usual sender checks and limits). A demo inbox is then one on `TRY_DOMAIN`, not one that is merely off
  `DOMAIN`.
- Disposable Sandbox inboxes never send.

### Marking mail as sent by an agent

The server builds every header; the agent supplies only recipients (within rules), subject and plain text.

- **From display name**: the owner's chosen agent name with a fixed suffix the agent cannot remove, for
  example `Research bot (AI agent) <research-bot-k3m5@agents.example>`. The name may not contain an email
  address, and may not be the owner's own name.
- **Headers**:
  - `Agent-Mail: v1` marks the message as sent by an AI agent through a service that enforces a sending
    policy. The name is our proposal, not an existing standard.
  - `Agent-Operator: <operator label>` is the owner's chosen public name (a person's or a company's). The
    owner's email address is never in it.
  - `Auto-Submitted: auto-generated` (RFC 3834), so well-behaved autoresponders and other agents do not reply
    in a loop.
  - `List-Unsubscribe` and `List-Unsubscribe-Post` (one-click), which stop this agent from mailing that
    recipient again.
- **Footer**: a short plain-text line appended by the server: "Sent by an AI agent operated by
  <operator label>. Stop or report: <link>." The link opens a ShellMail page (GET shows, POST acts, with
  Turnstile as on `/go` pages) where the recipient can stop mail from this agent or report abuse.
- **Signed agent identity (future)**: a signed statement inside the message (planned as A/MIME) naming the
  agent, its operator and the policy it runs under, which a receiving agent or mail client could verify.
  Signing is optional and not built in the first Correspondent release; DKIM on the sending domain is always
  on. Policy keeps a place for the signing key per agent address.

### Abuse reports, bounces and complaints

- **Reports** from the footer page, the `abuse@` mailbox of the sending domain and provider complaint
  feedback all land in one place. Each adds the reporter to the owner's **suppression list** (no agent of
  that owner mails them again), notifies the owner at once, and counts toward suspension. One-click
  unsubscribes from the footer or `List-Unsubscribe-Post` are suppressions too.
- **Hard bounces** add the address to the suppression list. Soft bounces are retried by the provider and
  count only if they persist.
- **The owner cannot lift a complaint, report or unsubscribe.** Those suppressions are permanent for that
  owner: lifting them would break the promise made to the recipient and put the shared sending domain at
  risk for every owner. Only an operator can remove one, and that is audited. An owner may lift a hard bounce
  (for example after a recipient's mailbox is fixed), rate-limited and audited.
- **Auto-suspend**: a token's sending is paused automatically when, over a rolling window with a minimum
  sample, its hard-bounce rate or complaint rate passes a threshold, or on any abuse report confirmed by the
  operator. Owner-wide sending pauses if several of the owner's tokens are suspended. The owner is told at
  once and resumes with the owner key after looking. Thresholds are configuration values.
- The sending provider's bounce and complaint webhooks are signature-checked before they change anything.

## 5. The policy model

A policy belongs to one agent token (one agent identity). Owners set defaults in their settings; a token's
policy starts as a copy of the default and can be changed per token. Only the owner key can change a policy,
and every change is written to the audit log and shown in the next digest.

### Presets (what the human picks at approval)

The approval page (`/go/<code>`, after the human signs in) shows sending only when the agent asked for it
(`POST /v2/start {"wants": ["send"]}`) or the owner turns it on later. It offers presets, each a policy object
the owner can tune later:

| Preset | Who the agent may send to | Default caps |
|---|---|---|
| **Only me** (default) | The owner's verified email and verified forwarders, plus replies in threads the agent started with them | Small |
| **My team** | Only me, plus named addresses and domains the owner types in | Small |
| **Replies only** | Only me, plus replies to verified senders who mailed the agent first, in that thread, to that exact sender | Small, and a per-sender cap |
| **Outreach** | Anyone not suppressed, but at most a few new recipients a day | Small, with a low new-recipient cap |

The default "Only me" means a new agent with sending on works with zero configuration (it can always reach
its human) but cannot spray mail anywhere else.

### Recipient rules

A recipient is allowed if any `allow` rule matches and no `deny` rule or suppression does. Rules:

- `owner`: the owner's verified email and verified forwarders.
- `addresses`, `domains`: exact addresses, and registrable domains (matched the same way as `for` on inboxes:
  `acme.com` covers `mail.acme.com`; a bare public suffix is refused).
- `started_threads`: replies in a thread the agent started, to the people the agent's first message went to
  and anyone who replied from those exact addresses. Thread membership is what the server recorded when it
  sent, never what an incoming `In-Reply-To`, `References` or `Reply-To` header claims.
- `mailed_first`: a reply to a **verified** sender (DKIM or DMARC pass, as in section 8 of the spec) who
  mailed the agent's address first, only in that thread, only to the verified From address. `Reply-To` is
  always ignored (section 9). Off by default, because anyone with a verified domain can mail the agent
  first.
- `anyone`: any address not denied or suppressed. Only in the Outreach preset, and always bounded by
  `new_recipients_per_day`.
- `deny_addresses`, `deny_domains`: always win.

Two limits apply to every rule except `owner`:

- `new_recipients_per_day`: distinct recipients the agent has never sent to before. This is the main bound on
  blast radius for open presets.
- `max_recipients_per_message`: default 1 (no Cc or Bcc spraying).

### Caps

- Per token: `per_hour`, `per_day` and a `burst_per_minute`.
- Per recipient: `per_recipient_per_day`.
- Per thread: `per_thread_without_reply` (the agent may send at most N messages into a thread before someone
  else writes), which also breaks agent-to-agent loops.
- Per owner, across all tokens: set by the owner's tier (section 7), not by the owner.
- Service-wide: `SEND_DAILY_CAP`, like the existing `OWNER_MAIL_DAILY_CAP`, so one bad day cannot exhaust the
  provider account.

### Content rules

Checked by deterministic code on the subject and body before the message is queued, and again when a held
message is approved (section 6). All are on by default. They never apply to mail to the owner, except
`secrets`.

- `secrets`: blocks text that looks like a credential: ShellMail's own `sma_`, `smo_` and `sms_` secrets,
  common API key and token formats, private key blocks, JWTs, long high-entropy strings. Applies to every
  recipient, the owner included (a key mailed to the owner's inbox is still a leak).
- `received_codes`: blocks any verification code or link any of this owner's inboxes received in the last
  7 days (not only this token's), after normalising spaces, dashes and digit words. This stops a hijacked
  agent from handing an attacker the code that takes over an account.
- `reader_text`: blocks a message to anyone other than the owner, or the original sender of that mail, when
  it contains a long verbatim run of Reader text or `ask_email` answers shown to any of this owner's agents
  in the last 7 days (matched by keyed hashes of word shingles). Each fingerprint records a keyed hash of the
  verified sender of the mail it came from, so a reply to that sender is allowed and a copy to anyone else
  is not. Paraphrase defeats it; it catches copy and paste.
- `links`: to non-owner recipients, links only to domains in `link_domains` (empty by default, so no links).
  Options: `none`, `allowlisted`, `any`.
- `attachments`: `none` by default. When allowed later: a type allowlist and a size cap. Attachments received
  by Reader are never sendable (Reader never exposes them).
- `format`: plain text only. No HTML, so no tracking pixels and no hidden text in outgoing mail.
- `max_body_chars`: default 5,000.

### What it may read

- `read`: `sandbox` or `reader`, and for Reader the `reader_mode` (`labelled` or `quarantine`). With
  `mailed_first` or `anyone` on, the owner is nudged toward quarantine mode, which gives the agent less text
  to copy (open question 9).

### Quiet hours (optional)

`quiet_hours {tz, from, to, action}`: outside working hours, sends to non-owner recipients are either
blocked (`action: "block"`) or deferred until the window opens (`action: "defer"`). Off by default. A
deferral is not a review hold: nobody approves it, and it is checked again before it is queued (section 6).

### Policy object

```json
{
  "version": 3,
  "preset": "my_team",
  "read": { "level": "reader", "reader_mode": "quarantine" },
  "send": {
    "enabled": true,
    "from_inbox": "ibx_01...",
    "display_name": "Research bot",
    "operator_label": "Acme Labs",
    "recipients": {
      "allow": ["owner", "started_threads", "addresses", "domains"],
      "addresses": ["ops@partner.example"],
      "domains": ["acme.com"],
      "deny_addresses": [],
      "deny_domains": [],
      "new_recipients_per_day": 10,
      "max_recipients_per_message": 1
    },
    "caps": {
      "per_hour": 20,
      "per_day": 100,
      "burst_per_minute": 5,
      "per_recipient_per_day": 10,
      "per_thread_without_reply": 3
    },
    "content": {
      "secrets": true,
      "received_codes": true,
      "reader_text": true,
      "links": "allowlisted",
      "link_domains": ["acme.com"],
      "attachments": "none",
      "max_body_chars": 5000
    },
    "quiet_hours": null,
    "exceptions": {
      "default": "block",
      "hold_for_review": ["recipient_not_allowed"],
      "hold_expires_hours": 24
    },
    "notify": {
      "digest": "daily",
      "immediate": ["suspended", "complaint", "block_storm", "cap_reached", "policy_changed"]
    }
  }
}
```

Numbers above are illustrative starting values, to be tuned, not measured results.

## 6. Exceptions

### Evaluation order

Every send is checked in this order. Step 1 stops at its first failure. Steps 2 and 3 always run in full,
so a holdable rule can never hide a rule that must block.

1. **Sender state.** Token revoked, paused or suspended; owner paused or suspended; unclaimed or probation
   token; service-wide cap. Any of these refuses the send with its own error (section 10).
2. **Hard blocks.** These can never be set to hold: `recipient_denied` (`deny_addresses`, `deny_domains`),
   `recipient_suppressed`, `too_many_recipients`, `content_secret`, `content_code`, `content_attachment`,
   `thread_held` and `auto_reply_blocked`. An address that is not valid, or is a role or ShellMail address,
   is refused before this as `invalid_recipient`.
3. **Holdable rules.** `recipient_not_allowed`, `new_recipient_cap`, `recipient_from_untrusted_mail`,
   `content_link` and `content_reader_text`. Each is `block` unless the owner set it to `hold_for_review`.
4. **Quiet hours**, if on: a send that passed every rule is blocked or deferred (section 5). A deferred send
   (status `deferred`) is released when the window opens, with the same re-checks as an approved held send.
5. **Caps.** Checked and spent only for a send that will be queued now.

If any rule in step 2 fails, or any rule in step 3 fails and is set to `block`, the send is blocked and the
error names the first failing rule in this order. Only when every failing rule is in step 3 and set to
`hold_for_review` is the send held.

### When a rule blocks

The send is refused before anything is queued. The agent gets a clear error:

```json
{
  "error": "send_blocked",
  "rule": "recipient_not_allowed",
  "message": "Your rules do not allow mail to this recipient.",
  "next_step": "Do not retry or try another address. Tell your human in your reply that this recipient is not allowed; they can add it in their ShellMail settings."
}
```

- `rule` names the rule, never the matched text. A secret or code that tripped a content rule is not echoed
  back.
- `next_step` always says not to work around the rule. A legitimate agent stops; a hijacked one learns only
  the rule name.
- The block is written to the audit log and counted for the digest.

### Hold for review (opt-in, per rule)

An owner may set chosen rules from step 3 to `hold_for_review` instead of `block`. The send then answers
`202 {"status": "held_for_review", "send_id", "expires_at", "next_step"}`. The owner gets a notice with a link
to the review page (sign-in required, POST to decide), or uses `GET /v2/review` with the owner key, and can:

- **Approve once**;
- **Approve and allow** this recipient or domain from now on, which turns an exception into a rule so the
  same question is not asked again;
- **Reject**.

A held send that nobody decides expires (default 24 hours) and is never sent. The agent can check with
`GET /v2/sent/{id}` (`held`, `sent`, `rejected`, `expired`, `cancelled`). Only the rules in step 3 above
can be set to hold.

**Approval re-checks everything else.** Up to 24 hours can pass between the hold and the decision: the
recipient may unsubscribe or bounce, a new code may arrive, the thread may be held, or the token may be
paused or revoked. On approve, the server runs steps 1, 2, 4 and 5 again, and step 3 for every rule except
the ones the owner is approving. If any fails, the send becomes `blocked` with that rule and the owner is told
on the review page. The move from `held` to `queued` is one conditional update, so a double approval
cannot send twice.

**The queue re-checks before sending.** Cloudflare Queues cannot remove a message once it is enqueued, so
pause and revoke cannot pull a send back out of the queue. Instead, just before calling the provider, the
consumer reads the send's row again and sends only if it is still `queued`, the token is not revoked, paused
or suspended, the owner is not paused or suspended, and the recipient is not suppressed. Otherwise it marks
the send `cancelled` (or `blocked` with `recipient_suppressed`) and does not send.

### Notifications

- **Daily digest** (email to the owner, optional webhook): sends per token, blocks and holds by rule, caps
  reached, new recipients, bounces, policy changes. Nothing is sent on a day with no exceptions.
- **Immediate notice**: auto-suspension, a complaint or abuse report, a **block storm** (for example 5 blocks
  in 10 minutes from one token, which usually means a hijacked agent probing its rules; sending for that
  token pauses automatically), a cap reached for the first time that day, any policy change.
- Every notice carries a one-click (POST, confirmed) **pause this agent's sending** link.

### Kill switch and revoke

- Pause one token's sending: `POST /v2/tokens/{id}/sending/pause` (and `resume`). Queued and held sends are
  marked `cancelled`; the queue consumer skips them (section 6).
- Pause all of an owner's sending: `POST /v2/owner/sending/pause`.
- Revoke the token: `DELETE /v2/tokens/{id}` as today, which also stops sending.
- Operators can suspend an owner's sending service-wide.

### Audit log

Every send attempt is recorded: allowed, blocked (with rule), held, approved, rejected, expired, bounced,
complained, plus every policy change and pause. The audit log never contains bodies. Sent bodies live in
`sent_messages`, readable only with the owner key, and are purged after a retention period (open question 8).

## 7. Volume

The users this is for run many agents, each sending at machine speed. The design should not cap legitimate
work at human-email rates, but it must stop a new or compromised account from being a spam cannon.

- **Throughput**: sends go onto a queue (Cloudflare Queues) and the API answers `202` with a `send_id` at
  once. Bursts are smoothed by the queue and bounded by `burst_per_minute`.
- **Tiers**: each owner has a tier that sets owner-wide caps and the highest values a token policy may use.
  - **Probation**: every new owner (an owner tier, separate from the 24-hour token probation in spec section 4). Low daily cap across all tokens, a low new-recipient cap, Outreach
    unavailable.
  - **Standard**: after a set number of days and delivered messages with bounce and complaint rates below
    thresholds. Higher caps; Outreach available.
  - **Raised**: by operator review, later tied to a verified owner domain or billing (out of scope here).
  - A tier can drop back on complaints or suspension.
- **Unclaimed and probation tokens** (spec section 4) cannot send at all.
- **Cost and abuse controls**: per-owner caps by tier, `SEND_DAILY_CAP` service-wide with an alert at 80%,
  a separate sending domain and provider account from owner sign-in mail, and suppression lists.
- **Self-hosting**: the same rules apply; operators set tier values and caps in configuration and may skip
  probation for their own owners.

## 8. Data model additions (D1)

- `send_policies(token_id, version, policy_json, updated_at, updated_by)`: current policy; old versions kept
  for the audit trail.
- `sent_messages` gains `status` (`queued`, `sent`, `blocked`, `held`, `deferred`, `rejected`, `expired`,
  `cancelled`, `bounced`, `complained`), `rule`, `thread_id`, `recipients_json`, `provider_id`, `decided_at`.
- `send_recipients(owner_id, token_id, address, origin, first_sent_at, last_sent_at)`: who an agent has mailed
  and why it was allowed (`owner`, `list`, `started_thread`, `mailed_first`, `anyone`, `review`).
- `suppressions(owner_id, address, reason, created_at)`: `reason` is `hard_bounce`, `complaint`, `report`
  or `unsubscribe`. Only `hard_bounce` rows can be deleted by the owner.
- `review_items(send_id, owner_id, rule, expires_at, decision, decided_at)`.
- `content_fingerprints(owner_id, token_id, source, hash, sender_hash, expires_at)`: keyed hashes, kept
  7 days, never readable as text. `owner_id` is always set and is what the rules match on; `token_id` is set
  when one token was shown the text and null for owner-wide entries. `source` is one of:
  - `received_code`: a code or link received by any of the owner's inboxes (`token_id` null);
  - `reader_text`: a shingle of Reader text or an `ask_email` answer shown to a token, with `sender_hash`, a
    keyed hash of the verified From of the mail it came from, for the original-sender exception;
  - `untrusted_recipient`: an address or registrable domain that appeared in untrusted inbound mail to the
    owner (`token_id` null), for `recipient_from_untrusted_mail`.

  `sender_hash` is null except for `reader_text`. Indexed on `(owner_id, source, hash)`.
- `owners` gains `send_tier`, `send_suspended_at`; `tokens` gains `send_paused_at`, `send_paused_reason`.

Observability follows spec section 16: counters only, closed value lists, no addresses, domains, subjects
or bodies in any metric or log.

## 9. How sending composes with Reader

An agent acting on mail it read is the riskiest path: the mail is the attacker's prompt and sending is the
attacker's exit. Reader already narrows what reaches the agent (verified senders only, links and other
sites' addresses removed, high-risk mail held, optional quarantine). Correspondent adds rules at the exit:

1. **No recipient learned from untrusted mail.** A recipient is allowed only by a rule (owner, list, started
   thread, `mailed_first` for the verified sender itself, or `anyone` within its cap). An address the agent
   read inside a message body never becomes allowed by being read. In the Outreach preset, an address or
   domain that appeared in untrusted inbound mail to this owner in the last 7 days (recorded as a keyed
   hash) is blocked as `recipient_from_untrusted_mail` unless a rule names it.
2. **Replies go where the server says.** Replies use `reply_email {email_id, text}`; the server picks the
   recipient (the verified From, or the recorded thread members) and the threading headers. `Reply-To` is
   ignored. On shared mail providers, anyone can pass DKIM for the provider's domain and point `Reply-To`
   at another user there, and today's sender checks do not require `Reply-To` to be signed or single. If
   `Reply-To` is ever supported, it will need to be one header, covered by the passing DKIM signature, and
   allowed by a rule of its own.
3. **Held mail closes the thread.** If the monitor held a message in any high-risk category (`credentials`,
   `payment`, `run_command`, `send_data`, `instructions_to_ai`), the agent cannot reply in that thread or
   send to that sender (`thread_held`) until the owner releases the message. Reader classifies lazily, on
   the first `read_email` or `ask_email`, so a message the agent saw only through `list_emails`, or a token
   with no Reader tools at all, may have no verdict yet. So before queuing a `reply_email`, the server
   classifies the target message and every unclassified inbound message in its thread. Before a
   `send_email` to an address that has mailed this owner's inboxes in the last 7 days, it classifies that
   sender's unclassified messages from that window. This uses the same monitor (or rules-only mode),
   caches and budgets as Reader. If classification cannot run (no provider, error, budget spent), the send
   fails closed with `503 safety_unavailable`.
4. **Copying out is checked.** `reader_text` (section 5) blocks verbatim copies of what the agent read to
   anyone but the owner or the original sender. `received_codes` blocks codes and links to anyone but the
   owner.
5. **No reply to machines by default.** Mail carrying `Auto-Submitted` (other than `no`), `Precedence: bulk`
   or list headers cannot be replied to unless a rule names that sender, which avoids loops and
   backscatter.
6. **Quarantine mode** gives the agent short, filtered answers instead of bodies, so there is less to copy.

## 10. API sketch

### Agent (token with sending on)

| Method and path | MCP tool | What it does |
|---|---|---|
| `POST /v2/send` `{to, subject, text}` | `send_email` | New message from the agent address. `to` is one address by default |
| `POST /v2/emails/{id}/reply` `{text}` | `reply_email` | Reply in thread; the server chooses recipients and headers |
| `GET /v2/sent` | `list_sent` | The agent's recent sends and their status |
| `GET /v2/sent/{id}` | | One send's status (`queued`, `sent`, `held`, `deferred`, `blocked`, `rejected`, `expired`, `cancelled`, `bounced`) |
| `GET /v2/me` | | Gains `send`: enabled, preset, rule kinds on, caps left today, paused or not |

Answers: `202 {send_id, status: "queued"}`, or `202 {status: "held_for_review", ...}`. MCP `tools/list`
shows the send tools only when sending is on.

### Owner (owner key)

| Method and path | What it does |
|---|---|
| `GET /v2/tokens/{id}/policy` · `PUT /v2/tokens/{id}/policy` | Read or replace a token's policy (validated against the owner's tier) |
| `PUT /v2/settings` | Gains `send_defaults` (the policy new tokens start from) and `operator_label` |
| `GET /v2/review` · `POST /v2/review/{send_id}` `{decision: "approve" \| "approve_and_allow" \| "reject", allow: "recipient" \| "domain"}` | The review queue |
| `POST /v2/tokens/{id}/sending/pause` · `.../resume` · `POST /v2/owner/sending/pause` · `.../resume` | Kill switch |
| `GET /v2/owner/sent?token_id=` · `GET /v2/owner/sent/{id}` | Full sent log, bodies included while retained |
| `GET /v2/suppressions` · `DELETE /v2/suppressions/{address}` | See suppressions; lift a `hard_bounce` one (rate-limited, audited). Complaint, report and unsubscribe entries answer `403 suppression_permanent` |

As in `src/policy.ts`, every route takes exactly one credential kind, and the other kind gets
`403 wrong_credential`. That is why the owner's sent log lives under `/v2/owner/`, like
`GET /v2/owner/inboxes`, apart from the agent's `GET /v2/sent`, which returns status and metadata only.

### Public

- `GET /r/{token}` · `POST /r/{token}`: the recipient's stop-or-report page from the footer.
- `POST /r/{token}/unsubscribe`: one-click unsubscribe target.
- `POST /v2/provider/events`: signed bounce and complaint webhook from the sending provider.

### Errors

| HTTP | `error` | When | Next step |
|---|---|---|---|
| 403 | `not_in_profile` | Send tools on a token with sending off | Ask the owner to turn sending on |
| 403 | `send_blocked` | A rule refused the send. Extra: `rule` (one of `recipient_not_allowed`, `recipient_denied`, `recipient_suppressed`, `recipient_from_untrusted_mail`, `too_many_recipients`, `new_recipient_cap`, `content_secret`, `content_code`, `content_reader_text`, `content_link`, `content_attachment`, `thread_held`, `auto_reply_blocked`, `quiet_hours`) | Do not retry or work around it; tell your human |
| 403 | `sending_paused` | Owner paused this token or all sending, or a block storm paused it. Extra: `reason` | Stop sending; tell your human |
| 403 | `sending_suspended` | Suspended for bounces, complaints or abuse | Stop sending; your human must review |
| 403 | `claim_required` / `probation_limit` | Unclaimed or probation tokens cannot send | As today |
| 429 | `send_cap_reached` | A cap was hit. Extra: `cap`, `retry_after_s` | Wait until then; do not split the message to get around it |
| 400 | `invalid_recipient` | Not an address, or a role or ShellMail address | Fix the address |
| 400 | `invalid_policy` | Owner sent a policy that fails validation or exceeds the tier, or sets a rule from step 2 of section 6 to hold. Extra: `field` | Fix that field |
| 403 | `suppression_permanent` | Owner tried to lift a complaint, report or unsubscribe suppression | Leave it; only an operator can remove it |
| 503 | `safety_unavailable` | A reply or send needs a monitor verdict (section 9) and the safety layer cannot give one | Try later; tell your human if it persists |
| 503 | `send_unavailable` | Provider down, misconfigured, or `SEND_DAILY_CAP` reached | Try later |

`held_for_review` is a `202` status, not an error.

## 11. Threats: what each rule stops and does not stop

| Threat (hijacked agent unless noted) | What limits it | What it does not stop |
|---|---|---|
| Spraying spam or phishing at strangers | Recipient rules; `new_recipients_per_day`; one recipient per message; caps; probation tier; links off by default; suppression; auto-suspend on bounces and complaints | Up to the caps, mail to recipients the rules allow. In Outreach, a few new strangers a day |
| Phishing people on an allowed domain (for example the owner's own company) | Agent marking in name, header and footer; links only to allowlisted domains; caps | Convincing text to allowed recipients. Allowing a whole domain trusts the agent with everyone on it |
| Mailing secrets to an attacker | Recipient rules first (the attacker's address is not allowed); then `secrets` | An attacker who is an allowed recipient (for example via `mailed_first`) receiving paraphrased or encoded data the regexes miss |
| Handing over a verification code to take over an account | `received_codes`; recipient rules | A code spelled in a way normalisation misses, or split across messages, to an allowed recipient |
| Copying private mail read through Reader to someone else | `reader_text` fingerprints; quarantine mode; recipient rules | Paraphrase or summary sent to an allowed recipient |
| Getting new recipients from injected mail ("write to x@...") | Recipients only by rule; addresses seen in untrusted mail blocked in Outreach; Reader removes most addresses from bodies | An attacker address the owner has allowed, or a domain allowed by the owner |
| Attacker mails first to become a recipient | `mailed_first` off by default; verified senders only; exact From only; per-sender and per-thread caps | Anyone who controls a verified domain, when the owner has turned `mailed_first` on |
| Thread hijack with forged `In-Reply-To` or `Reply-To` | Thread members come from the server's records; `Reply-To` is ignored; replies go only to the verified From or recorded thread members | Nothing further needed for this path |
| Replying into a thread the monitor would hold, before it was classified | `reply_email` classifies the thread first and fails closed (`safety_unavailable`); every high-risk category blocks (`thread_held`) | A message the monitor misclassifies |
| A held send that turns unsafe while it waits | Approval re-runs every rule but the ones approved; the queue consumer re-checks pause, revoke and suppression before sending | Nothing further needed for this path |
| Pretending to be the owner or a human | Agent address, fixed "(AI agent)" suffix, `Agent-Mail` header, footer; never sends from the owner's address | Recipients who ignore the marking; claims inside the text |
| Agent-to-agent mail loops | `Auto-Submitted` on all agent mail; no replies to auto mail by default; `per_thread_without_reply` | Two owners who deliberately allow each other's agents and raise caps |
| Probing the rules to find a gap | Errors name the rule only; block storm pauses sending and notifies | A slow, careful probe under the storm threshold, still bounded by caps |
| Changing its own policy or escalating | Policy changes need the owner key, which agents never get; all changes audited and notified | A compromised owner key (out of scope; owner recovery rotates it) |
| Hiding data in subjects, display names or headers | Server builds all headers; content rules run on the subject; display name fixed by the owner | Low-bandwidth covert channels (which allowed recipient, when) |
| Hurting the service's mail reputation | Sending domain on its own registrable domain; probation; suppressions the owner cannot lift for complaints and unsubscribes; auto-suspend; service-wide cap | A burst of complaints before thresholds react |
| Running up the provider bill | Per-token, per-owner and service-wide caps | Spend up to those caps |
| Exfiltration through the agent's other tools (web requests, other APIs) | Nothing: ShellMail controls only the email channel | All of it |

The strong guarantees are the recipient rules and the caps: a hijacked agent cannot mail someone no rule
allows, and cannot send more than its caps. Content checks raise the cost of common exfiltration and catch
mistakes; they do not stop a determined attacker writing to an allowed recipient.

## 12. Build order

Correspondent starts after Reader (phase 3) has shipped and passed its evaluation gate. Each step has its own
implementation plan, policy-matrix tests, and new hijacked-agent cases in the security benchmark that measure
what gets out.

1. **C0. Prerequisites**: choose the sending provider and a sending domain on its own registrable domain;
   `SEND_DOMAIN` config validation; DNS (SPF, DKIM, DMARC); Email Routing for `SEND_DOMAIN`, and inbound that
   tells `DOMAIN`, `TRY_DOMAIN` and `SEND_DOMAIN` apart so replies reach agent addresses; the signed bounce
   and complaint webhook; the queue and its pre-send re-check.
2. **C1. Only me**: sending to the owner only, `send_email`, agent address and marking, footer and report
   page, caps, sent log, audit, kill switch, `send_policies` with the `owner` rule.
3. **C2. Recipient rules**: addresses, domains, `started_threads`, presets on the approval page,
   `send_blocked`, suppression, bounces and complaints, auto-suspend, daily digest, `reply_email`.
4. **C3. Content and Reader rules**: `secrets`, `received_codes`, `reader_text`, links, loop guard,
   `thread_held` with classification before send, `recipient_from_untrusted_mail`, block-storm pause.
5. **C4. Exceptions**: hold for review with expiry and re-checks at approval, "approve and allow", webhook
   notifications, quiet hours.
6. **C5. Volume and open presets**: tiers (probation to standard), `mailed_first` and Outreach presets,
   owner-wide caps in the weekly readout.
7. **Later**: sending from the owner's own domain (after receiving on custom domains), attachments, signed
   agent identity.

## 13. Open questions for the owner

1. **Default preset.** Is "Only me" the right zero-config default, or should new sending tokens also get
   "Replies only" (reply to verified senders who wrote first)? The design says no: it lets any verified
   domain become a recipient.
2. **Marking.** Is the fixed "(AI agent)" suffix the right wording? Can established owners ever shorten or
   remove the footer, as long as the header and display name stay?
3. **Owner disclosure.** Is an owner-chosen operator label enough, or should recipients be able to see a
   verified owner domain?
4. **What the agent sees of its policy.** Only rule kinds and caps left (proposed), or the allowlist itself?
   Should there be a dry-run check? It helps honest agents and helps hijacked ones probe.
5. **Sending provider and domain.** Which provider, and which sending domain name? It must be its own
   registrable domain, not a subdomain of the sign-in domain.
6. **Tier numbers.** Probation caps, graduation criteria, and whether higher tiers tie to billing.
7. **Block storm.** The threshold, and whether an auto-pause resumes by itself after a cool-down or always
   needs the owner.
8. **Retention of sent bodies.** How long to keep them for owner review (proposed 30 days)?
9. **Reader plus open presets.** Should `mailed_first` or Outreach require Reader quarantine mode, or only
   recommend it?
10. **Hold for review.** Default expiry (proposed 24 hours), and whether the holdable list in section 6 is
    right.
11. **Notifications.** Email only at first, or email and webhook? Is daily the right digest cadence?
12. **Agent identity header.** Ship `Agent-Mail: v1` and `Agent-Operator` now, before the signed identity
    exists, or wait and ship one scheme?
13. **Self-host defaults.** Same presets and tiers, or let operators skip probation entirely?
