# Proposal: a no-signup first run for ShellMail v2

Status: proposal · 2026-12-26 · Method: structured debate. A pro advocate and a con advocate argued independently from the same fact base, and a judge ruled.
Inputs:
- Spec §2–4, 7–9 (`docs/superpowers/specs/2026-12-25-shellmail-v2-design.md`)
- Distribution research (`docs/research/2026-12-26-distribution-channels.md`)
- Plugin design §3.2 and §5.1 (`docs/research/2026-12-26-openclaw-plugin-design.md`)
- Code on branch `p1/7-signature-hardening`, read-only
- Vendor pages, fetched 2026-12-26

Claims are marked **verified** (read in code or on a vendor page today) or **inferred** (reasoned, not tested).

---

## 0. Ruling in one screen

**Chosen: variant (c), plus a narrow version of (b)+(d). Ship it in two stages.**

**Stage A (ship now, about 4 days).**
1. Close the holes in today's signup gate (§5.1). These matter whatever is decided here.
2. Fold human verification into the first tool call, using a device flow with a **link** instead of a code read aloud (§5.3).
   - The agent gets a usable token the moment its human clicks once.
   - The owner key is shown only on the web page, never to the agent.
3. Optionally, from the very first call, give the agent an anonymous **demo inbox**.
   - It lives on a separate registrable domain.
   - It accepts mail **only from ShellMail's own demo sender**.
   - "It worked" happens in seconds, and the inbox is worth nothing to an account farm.

**Stage B (pre-registered, off by default).** An anonymous inbox that receives real third-party codes, on the separate domain only, with the exact limits in §6. It turns on only when **all** the conditions in §6.1 hold. The main one is funnel data showing that the human-approval step is where people drop off.

**Rejected:**
- **(a) No change.** It ignores a measured 0.5% install-to-active rate and leaves today's gate holes open.
- **(b) on the main domain.** That puts the product's one irreplaceable asset at risk: an unlisted `shellmail.ai`.
- **(d) as a subdomain (`try.shellmail.ai`).** It does not isolate reputation, because blocklists record registrable domains.

---

## 1. Facts the debate rests on

| Fact | Source | Status |
|---|---|---|
| About 13 active users against thousands of installs: ClawHub skill about 2.4k all-time (+27% a month); npm CLI about 208, SDK about 104, MCP about 107 a month | distribution research §0, §2 | as reported |
| No funnel data exists: we do not know whether people drop at install, first call, email step, or first code | distribution research §2 item 2 (funnel events are a to-do) | verified (absence) |
| Owner signup normalizes email by lowercase and regex only. It does not refuse `@shellmail.ai`, `.invalid`, or Gmail dot/plus variants | `src/api/owners.ts` `normEmail`, `EMAIL_RE` | verified |
| A ShellMail inbox can probably serve as the owner email for a *new* owner: the code mail from `noreply@shellmail.ai` is DKIM-signed, and `wait_for_code for=shellmail.ai` would extract it. That is roughly 20 new owners an hour per IP, each with 500 inboxes | `owners.ts`, `inboxes.ts` | **inferred, untested** |
| Rate-limit keys use the raw `CF-Connecting-IP`. An IPv6 /128 is one bucket, so one /64 gives effectively unlimited buckets. Raw IPs are stored about 25 h in `rate_events` | `owners.ts` `clientIp`, `retention.ts` | verified |
| Owner-key token minting has no rate limit. Per owner: 500 live inboxes, and 60 creations an hour per token | `owner-admin.ts`, `inboxes.ts` | verified |
| `verifyOwner` on an email that already has an owner **rotates the owner key** (recovery semantics) | `owners.ts` line ~110 | verified |
| Retention purges inboxes, codes, rate events and audit rows, but never `owners` rows | `retention.ts` | verified |
| Inbound per inbox: 10 MB max message; defer at 2,000 held or 300 verified an hour; an expiring inbox permanently rejects unverified mail past 500. Raw mail goes to R2 unless `discard_bodies` is set | `inbound/handler.ts` | verified |
| Inbound CPU is 8–23 ms per message (Workers Free allows 10 ms) | staging report | verified (staging) |
| AgentMail self-signup: `human_email` is optional. Without it you get a receive-only inbox, 1 inbox, no send. OTP valid 24 h, 10 attempts. After verifying: 3 inboxes, 100 mails a day, recipient ramp of 3 an hour, 5 a day, 10 a week. No unclaimed TTL or public rate limit is stated | docs.agentmail.to/agent-onboarding | verified 2026-12-26 |
| Neither `shellmail.ai` nor `agentmail.to` is on disposable-email-domains (12,730 entries), FGRibreau/mailchecker (57,703) or ivolo/disposable-email-domains | raw lists, checked 2026-12-26 | verified |
| disposable-email-domains wants "a screenshot … of a page where one can generate a disposable email address" and lists "only second level domains" | repo README | verified |
| Cloudflare pricing. Workers Paid: $5 a month, 10M requests and 30M CPU-ms included. D1 Free: 100k writes a day (then **blocks**); Paid: 50M writes a month included, then $1 per million. R2: $0.0185 per GB-month, Class A $4.50 per million. Rate Limiting binding: per location, 10 s or 60 s windows only | developers.cloudflare.com pricing and limits pages | verified 2026-12-26 |
| Resend Free: 3,000 mails a month, **100 a day**. Pro: $20 a month for 50k | resend.com/pricing | verified 2026-12-26 |
| Turnstile needs a browser widget | Cloudflare docs | verified |

---

## 2. The debate

### 2.1 Pro: ship (b)+(d) now, with (c) as the claim

- **Activation is the bottleneck, and the email detour is our only controllable step.** Assume about 650 new skill installs a month, 40% making a first call, and 15% of those finishing email verification (all inferred). That gives about 39 verified owners a month, consistent with about 13 actives after churn. If a first call with no signup succeeds about 90% of the time, about 230 agents a month see a real code. A 15% claim rate on those doubles verified owners.
- **(c) alone fails for headless installs.** Examples are Browser Use Cloud, an OpenClaw gateway on a VPS, and CI, where nobody reads the terminal before a 15-minute code expires.
- **Limits bound everything.**
  - Per IP: 3 an hour and 10 a day.
  - Per /24 or /48: 10 an hour.
  - Per ASN: 300 a day.
  - Globally: 2,000 a day.
  - Per sandbox: 3 inboxes with a 1 h TTL.
  - Per inbox: 25 messages of up to 1 MB each.
  - Bodies are never stored.
  - The key control: **`for` is mandatory, and each anchor site gets at most 200 anonymous inboxes a day**, because farms concentrate on one target.
- **Worst-case cost is about $7 a month including the $5 base.** That is 150k messages a day at about 23 ms CPU and about 8 D1 writes each, with no R2.
- **Today's gate is the bigger hole.** Recursive signup gives about 10,000 addresses an hour per IP, against 9 an hour per IP for the proposed tier.
- **Isolate reputation with a separate registrable domain.** When a site rejects the trial domain, that becomes the prompt to claim.
- **Privacy upside:** the trial collects no email.
- **Competition:** AgentMail already offers this, and its domain is still unlisted.

### 2.2 Con: don't ship anonymous; ship (c), fix the gate, instrument

- **The unlisted domain is the product.** An unauthenticated, documented `POST /v2/sandbox` is exactly the "page that generates a disposable address" that list maintainers ask for. A listing breaks every paying user's signups, and delisting across forks and commercial validators is slow and outside our control.
- **A subdomain does not isolate.** Lists record second-level domains, and validators match parent domains. A separate domain does isolate, but it burns fast, and then the trial demos a broken product. Accounts the agent opened during the trial stay bound to a burned address.
- **The abuse controls are weak here.**
  - Per IP: IPv6 /128 buckets are effectively unlimited from one /64. Residential proxies cost about $1–4 per GB (inferred).
  - Global cap: whoever exhausts it holds the kill switch. With 170 IPs at 3 an hour, a 500-a-day cap is gone in an hour (inferred).
  - Per ASN: limits land on our real market (AWS, GCP, Codespaces).
  - Proof-of-work: anything a laptop solves in 2 s costs a GPU farm almost nothing. About 1e10 SHA-256 a second costs about $0.30 an hour (order of magnitude).
  - Turnstile: needs a browser, which an MCP stdio client does not have.
- **What we would be offering is a free, DKIM-verified OTP-solving API.** That is the primitive account farms pay SMS-activation services for. A verified owner gives an abuse complaint an accountable human; an anonymous tier gives an IP kept 25 h.
- **The real costs are operational, not money.**
  - On Free, D1 blocks *everyone* at 100k writes a day, which is about 20k messages at about 5 rows each.
  - Terms, privacy policy, AUP and an abuse contact don't exist yet (follow-ups: the site's Privacy and Terms links point to `#`).
  - This is a solo maintainer.
- **No evidence locates the drop-off.** The one data point says fewer than half of connected users ever make a tool call, so removing the email step does nothing for those who never call.
- **The claim flow has real problems.**
  - The `.invalid` placeholder passes `EMAIL_RE`, so anyone can make Resend bounce.
  - Reusing `/v2/owners/verify` for claims rotates an existing owner's key.
  - Training humans to read a 6-digit ShellMail code back to an agent sets up a takeover: an attacker starts a claim for a victim's email, the victim gets a *recovery* code, and reading it out hands over their owner key (inferred, depends on wiring).
- **Con's alternative:** a device-flow first call with a link, a loopback demo code, funnel events, and the gate fixes.
- **Con would support today** an anonymous tier that receives **only ShellMail's own mail**.

### 2.3 Cross-examination (judge's notes)

| Point | Holds? | Why |
|---|---|---|
| Pro: "the gate is already the bigger hole" | **Yes, and it argues for fixing the gate, not removing it.** | Both sides found the same recursive-signup hole. It closes in about 2 hours of work (§5.1). Once it's closed, the con's "an accountable email is the defence" becomes true. |
| Pro: "headless installs have no human" | **Partly.** | Headless agents still have a human *channel*: OpenClaw talks over Telegram/Slack, and Browser Use jobs report back. A device-flow **link** with a 72 h life (not 15 min) can be relayed through that channel and clicked later. The pro case assumed a 15-minute code. |
| Pro: per-anchor cap of 200 a day | **The mechanism is good; the number is too high.** | Total legitimate trial demand is about 5–25 a day across *all* sites (§6.3). 200 for one site is 10–40× all legit traffic. |
| Pro: cost of about $7 a month | **Yes.** | The con agrees money isn't the argument on Paid. Free tier is a self-hoster issue: keep the tier off by default. |
| Con: a separate domain "burns fast, so the demo breaks" | **Yes for real sites; no for a demo we control.** | A loopback demo can't be broken by third-party blocklists. A burned trial domain hurts only Stage B. |
| Con: a global cap is a kill switch for attackers | **Yes, unless exhaustion degrades into (c).** | If the anonymous tier falls back to the device flow when capped, an attacker can only take away the shortcut, never onboarding itself. |
| Con: PoW is useless | **Mostly yes.** | It taxes naive scripts only. Not worth the client complexity at launch. |
| Con: no evidence the email step is the drop-off | **Yes. This decides it.** | A one-way door (domain reputation) shouldn't be opened on an assumption that a 4-day, reversible change plus instrumentation can test within weeks. |
| AgentMail is unlisted despite self-signup | **Real evidence, but weak.** | It's three GitHub lists, not commercial validators, and its unclaimed tier allows 1 inbox, not a farm-friendly API. |

---

## 3. Variant scorecard

Scores are 1–5, where 5 is best for ShellMail.

| | Activation | Abuse exposure | Main-domain risk | Privacy | Ops burden | Reversible | Effort |
|---|---|---|---|---|---|---|---|
| (a) No change | 1 | 3 (gate holes stay) | 4 | 3 | 5 | 5 | 0 d |
| (b) Anonymous on main domain | 5 | 1 | **1** | 4 | 2 | **2** (listing is sticky) | 2–3 d |
| (c) Device-flow link in first call | 3–4 | 4 | 5 | 3 | 4 | 5 | 2 d |
| (d1) Anonymous on `try.shellmail.ai` | 5 | 1 | **1** (lists record shellmail.ai) | 4 | 2 | 2 | 3 d |
| (d2) Anonymous on a separate registrable domain | 4 (trial domain gets blocked by real sites over time) | 2 | 4 | 4 | 2 | 4 | 3–4 d |
| **Chosen: (c) + loopback demo on a separate domain; (d2) as a gated Stage B** | **4** (5 if Stage B triggers) | **5** in Stage A | **5** | 4 | 4 | 5 | 4 d (+1.5 d for B) |

---

## 4. Ruling

1. **Fix the gate first.** This happens in every variant (§5.1).
2. **Make the first tool call do onboarding** with a device flow (§5.3). The human clicks one link and doesn't read a code to the agent. A link lasts 72 h, so a human who is away can approve later.
3. **Give the agent an instant demo** (§5.4). It's an anonymous inbox on a separate registrable domain (`TRY_DOMAIN`) that accepts mail only from `demo@DOMAIN`. That proves that create, receive and extract all work, in under 10 s and with zero farm value.
4. **Instrument the funnel** server-side with aggregate counters only (§5.6).
5. **Stage B**, anonymous real-site inboxes on `TRY_DOMAIN`, is fully specified (§6) but ships disabled. It turns on only under the §6.1 conditions.
6. **Self-hosted default:** every anonymous path is off (`SANDBOX_MODE=off`). Hosted runs `SANDBOX_MODE=demo` in Stage A.

---

## 5. Stage A specification

### 5.1 Gate fixes (needed under any option, about 0.5 d)

1. `normEmail` refuses owner emails whose domain is `DOMAIN`, `TRY_DOMAIN` or a subdomain of either, and any `.invalid`, `.test`, `.example` or `.localhost` TLD. Error: `400 invalid_email`, "use your own email, not a ShellMail address". This closes the recursive signup.
2. **Rate-limit identity for email**, used only for rate-limit keys; the stored email is unchanged:
   - For `gmail.com` and `googlemail.com`, drop dots and `+tag`.
   - For all domains, drop `+tag`.
3. **IP buckets** become `HMAC-SHA256(RATE_KEY_SECRET, prefix)`:
   - The prefix is the /32 for IPv4 and the /64 for IPv6.
   - A second key covers the /24 (IPv4) or /48 (IPv6).
   - No raw IP is stored. `RATE_KEY_SECRET` is a Worker secret; rotate it monthly.
4. **Owner-mail budget.** A global cap on code and link mail per day is checked before the mailer is called:
   - `OWNER_MAIL_DAILY_CAP`, default 80, which leaves Resend Free headroom (100 a day).
   - Hosted on Resend Pro can raise it to 1,500.
   - At the cap: `503 mailer_busy`, with "try again in N hours".
5. **`POST /v2/tokens`:** 20 an hour per owner, and at most 50 live tokens per owner.

### 5.2 Data model (migration `0009_start_sessions.sql`)

```sql
ALTER TABLE owners ADD COLUMN tier TEXT NOT NULL DEFAULT 'verified';   -- 'verified' | 'unclaimed'
ALTER TABLE owners ADD COLUMN unclaimed_expires_at TEXT;               -- set only for tier='unclaimed'
ALTER TABLE owners ADD COLUMN origin_client TEXT;                      -- e.g. 'openclaw-plugin/1.0.0', strict pattern, no PII
CREATE INDEX idx_owners_unclaimed ON owners(tier, unclaimed_expires_at);

CREATE TABLE start_sessions (
  id TEXT PRIMARY KEY,                 -- ses_…
  secret_hash TEXT NOT NULL UNIQUE,    -- the agent polls with this; sha256
  user_code TEXT NOT NULL UNIQUE,      -- 8 chars, RFC 8628 alphabet BCDFGHJKLMNPQRSTVWXZ (~34.6 bits), shown as WXYZ-2345 style
  email TEXT,                          -- optional, supplied by the agent or typed on the page
  status TEXT NOT NULL,                -- 'pending' | 'approved' | 'denied' | 'expired'
  owner_id TEXT REFERENCES owners(id), -- the unclaimed demo owner, if a demo was issued
  token_id TEXT REFERENCES tokens(id), -- the agent token this session upgrades or issues
  client TEXT,
  ip_bucket TEXT NOT NULL,             -- HMAC'd /64 or /32, never a raw IP
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,            -- created_at + 72h
  approved_at TEXT
);
CREATE INDEX idx_start_sessions_expiry ON start_sessions(expires_at);

CREATE TABLE funnel_daily (            -- aggregate counts only
  day TEXT NOT NULL, event TEXT NOT NULL, client TEXT NOT NULL DEFAULT '', n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event, client)
);
```

- **Unclaimed owners** use the placeholder email `unclaimed+<owner_id>@unclaimed.invalid` (needed because `email NOT NULL UNIQUE` can't be relaxed without a table rebuild). Fix 5.1.1 makes that address unreachable through `POST /v2/owners`.
- **Unclaimed owners never get an owner key.** `owner_key_hash` is a random value that is never returned.
- **Unclaimed settings** are fixed: `{default_ttl:"1h", max_ttl:"1h", allow_keep:false, discard_bodies:true}`. Discarding bodies means the tier never writes R2 objects, and a later merge never conflicts with an owner's body policy.
- **Magic links reuse `owner_codes`** with `purpose='link'`. `code_hash` is the sha256 of a 32-char random link token. It expires after 24 h and allows 5 attempts.

### 5.3 API: device flow folded into the first tool call

```
POST /v2/start                      auth: none
  body: {email?: string, client?: string, demo?: boolean (default true)}
  201: {
    session_secret: "sms_…",              # agent/client keeps this; never logged
    user_code: "WXYZ-2345",
    verify_url: "https://shellmail.ai/go/WXYZ-2345",
    expires_at: "+72h",
    poll_interval_s: 2,
    demo: {agent_token: "sma_…", inbox_id, address: "k3…@<TRY_DOMAIN>", expires_at: "+1h"} | null,
    message: "Ask your human to open verify_url and approve. Until then, only the demo inbox works."
  }

POST /v2/start/poll                 auth: none (session_secret in body)
  body: {session_secret, wait?: 0..60}
  200 pending  : {status: "pending", expires_at}
  200 approved : {status: "approved", agent_token: "sma_…", profile: "sandbox"}   # same token as demo.agent_token if one was issued
  410          : {error: "session_expired" | "session_denied", next_step: "POST /v2/start again"}

GET  /go/:user_code                 HTML. Email field (prefilled if given), Turnstile widget (a browser is present here), "Send me a sign-in link"
POST /go/:user_code                 sends a magic link (rate limits as owner codes + the global budget in 5.1.4)
GET  /go/link/:token                HTML confirm page: shows the user_code, client name, country of the requester, and the Approve and Deny buttons
POST /go/link/:token                approve or deny (a POST, so mail scanners that pre-fetch links can't approve)

POST /v2/demo/send                  auth: agent (unclaimed allowed); emails a demo code from demo@DOMAIN to the demo inbox. 1 per session.
```

**Approve semantics.** This is a separate code path that never calls `verifyOwner`.

- **New email:** the unclaimed owner becomes the real owner. The approval sets `email` and `email_verified_at`, sets `tier='verified'` and default settings, and clears `unclaimed_expires_at`.
  - The new **owner key appears once on the web page only.** It never reaches the agent.
  - The session token keeps working, now with full Sandbox limits on `DOMAIN`.
- **Email already has an owner:**
  - The token is re-parented to that owner (`UPDATE tokens SET owner_id`), and so are its live demo inboxes.
  - The owner key is **not** rotated and **not** shown.
  - The page reads: "Added agent `<client>` to your account."
  - This fixes the rotation and takeover issues in §2.2.
- **Deny:** revokes the token and purges the demo owner.

**The client experience** (MCP, CLI, plugin, SDK), when there's no token:
1. The first `create_inbox` calls `/v2/start` and stores `session_secret` in local state (for the plugin, its state store, outside the model's context).
2. It returns the demo inbox, plus one line for the model to relay: "To use ShellMail on real sites, your human opens <verify_url> (one click)."
3. Every later call checks `/v2/start/poll?wait=0` until approved, then switches tokens transparently.
4. The `user_code` is fine to show the model: it's only a lookup handle, and approving it needs the human's mailbox.

### 5.4 Demo inbox rules (Stage A anonymous surface)

- Issued only by `/v2/start`. That means 1 unclaimed owner, 1 token and 1 inbox per session, with a TTL of 1 h. A token whose owner is unclaimed can't create more inboxes.
- The address is `<random10>@TRY_DOMAIN`, a separate registrable domain on its own Cloudflare zone, routed to the same Worker. Approximate cost: about $10–20 a year plus about 30 min of setup. If `TRY_DOMAIN` is unset, `demo` is `null` and the device flow still works.
- **Inbound** to an inbox whose owner is unclaimed is accepted only when `sender_verified = 1` and the From address equals `demo@DOMAIN` exactly. Anything else gets a permanent reject ("Address not accepted"), with nothing parsed into D1 beyond the lookup. The owner-code sender is `noreply@`, not `demo@`, so a demo inbox can't receive signup codes.
- Max message 64 KB, and 3 messages per inbox in total.
- `POST /v2/demo/send` is limited to once per session and is counted in the global owner-mail budget.

### 5.5 Policy changes

- `Principal` for agents gains `tier: 'verified' | 'unclaimed'`.
- `RouteRule` for agents gains an optional `unclaimed?: true`. **Deny by default:** `authorize` refuses an unclaimed principal on any route without it, with `403 claim_required`. The `next_step` is "Ask your human to open <verify_url>".
- Only these routes allow unclaimed tokens: `GET /v2/inboxes`, `GET /v2/inboxes/:id/code`, `GET /v2/inboxes/:id/emails`, `DELETE /v2/inboxes/:id` and `POST /v2/demo/send`.
- In Stage A, `POST /v2/inboxes` stays closed to unclaimed tokens. Stage B opens it.
- New `auth:"none"` routes: `POST /v2/start`, `POST /v2/start/poll`, plus the `/go/*` HTML routes. They go into `ROUTES`, so the policy-matrix test covers them.

### 5.6 Retention, privacy and the funnel

- **New retention step `unclaimed`.** For owners with `tier='unclaimed'` and `unclaimed_expires_at <= now` (72 h), at most 100 per run, it:
  - purges their inboxes (`purgeInbox`)
  - deletes their tokens, audit rows and owner row
  - deletes expired `start_sessions`
- **Audit:** an unclaimed owner's rows are deleted with the owner. Owner-less refusals stay in Worker logs (spec §4).
- **Privacy:** an anonymous session holds no email, no body and no raw IP. It keeps an HMAC'd bucket for up to 72 h, and the stored rate key for 25 h.
  - The approval page shows the requester's *country* (from `request.cf.country`, not stored).
  - Before launch, publish a privacy note saying exactly this.
- **Funnel counters**, incremented in `funnel_daily`:
  - `start_created`, `demo_code_returned`, `link_sent`, `approved`, `denied`, `expired_unapproved`
  - `first_real_code` (the first `wait_for_code` success on a verified owner)
  - `active_d7`
  - Grouped by the `client` pattern only.

### 5.7 Stage A limits

| Control | Limit | Key |
|---|---|---|
| `/v2/start` per IP bucket | 3 an hour, 10 a day | HMAC /32 or /64 |
| `/v2/start` per wide prefix | 30 a day | HMAC /24 or /48 |
| `/v2/start` global with a demo | 1,000 a day (`START_DEMO_DAILY_CAP`); past that, demo is `null` and the session is still issued | global |
| `/v2/start/poll` | 120 a minute per session | session |
| Magic-link sends | 5 an hour and 10 a day per canonical email; 20 an hour per IP bucket; global budget per §5.1.4 | as owner codes |
| Approve-page attempts | 10 a day per user_code; denial, expiry or a bad token all count | user_code |
| Session lifetime | 72 h; link 24 h | |
| Demo inbox | 1 per session, 1 h TTL, 3 messages, 64 KB, demo sender only | |

### 5.8 Stage A abuse and cost

- **Account farms:** zero value. The only mail a demo inbox accepts is our own.
- **Email bombing through magic links** is bounded by the canonical-email limit (10 a day per victim) and by the global budget (80 a day on Resend Free). The worst case is the budget running out, which delays legitimate signups for the rest of the day, with a `mailer_busy` error.
  - Turnstile on `/go/:user_code` is the place to stop scripts: a browser *is* present there.
  - Sessions created with `email` in the body get the link only after the human loads the page and passes Turnstile. So `/v2/start` itself can never trigger mail.
- **Cost at the caps on Workers Paid, worst case:**
  - D1 writes: 1,000 sessions a day × (about 12 writes for session, owner, token, inbox and rate rows, plus about 3 demo messages × 5) is about 27k writes a day, or about 0.8M a month. That's inside the included 50M, so $0.
  - Requests: polls at 120 a minute per session are a client bug, not a cost model; a well-behaved client long-polls at about 1 request a minute. About 1,000 × 60 a day is about 1.8M a month, inside the included 10M.
  - Resend is the binding cost: demo plus link mail at about 2 per approved session. Resend Free allows 100 a day; Pro at $20 a month covers about 800 sessions a day.
  - **Net: $0–20 a month.**

---

## 6. Stage B: an anonymous real-site inbox (specified, gated)

### 6.1 Conditions to switch it on (all required)

1. At least 4 weeks of Stage A funnel data with at least 200 `start_created`, showing that **at least 40% of sessions that returned a demo code expire unapproved**. In other words, the human click is the drop-off.
2. Terms, an Acceptable Use Policy, a privacy note and an `abuse@` contact are published. The follow-ups say these are needed before launch anyway.
3. `TRY_DOMAIN` is live on its own zone, and the CI blocklist monitor (§7, T20) is green for both domains.
4. The kill switch (`SANDBOX_MODE=demo`) has been tested to take effect without a deploy, through a D1 settings row read with a 60 s cache.

### 6.2 What changes in Stage B

- `SANDBOX_MODE=open` lets unclaimed tokens call `POST /v2/inboxes` and accept inbound mail from **verified senders on the inbox's anchor site**.
- `for` becomes **required** for unclaimed tokens (`400 for_required`).
- Mail from any other site, and unverified mail beyond the cap, gets a permanent reject. It is never stored, which saves both storage and farm value.

### 6.3 Exact limits and why

Expected legitimate demand: about 650–1,000 new installs a month. At 30–50% making a first call, that's about 200–500 trials a month, or **about 7–17 a day** across all sites (inferred). Each limit below is set at 10–40× that.

| Control | Limit |
|---|---|
| Unclaimed sandboxes per IP bucket (/32, /64) | 2 an hour, 4 a day |
| Per wide prefix (/24, /48) | 10 a day |
| Per ASN (`request.cf.asn`) | 60 a day (an anomaly brake, not a block of cloud ASNs) |
| Global | 300 a day and 50 an hour (`SANDBOX_DAILY_CAP`). **When the cap is hit, the client falls back to the Stage A flow**, so an attacker can take away the shortcut but never onboarding |
| Per unclaimed owner | 1 token, 3 live inboxes, **10 inbox creations in its lifetime**, TTL fixed at 1 h, `keep` refused |
| **Per anchor site, all unclaimed owners** | **20 inboxes a day** (`sandbox-site:<site>` rate key). The demo site is exempt. When hit, the response is `429 site_busy`, telling the agent to ask the human to approve for unlimited use |
| Inbound per unclaimed inbox | 10 messages in total. Only verified mail from the anchor site is accepted; at most 3 rejected attempts are counted before a permanent reject. 256 KB max. `discard_bodies` is forced |
| Unclaimed lifetime | 72 h, then purged (§5.6) |
| Proof-of-work | None. It's weak against GPUs (§2.2) and kept only as an escalation lever |

### 6.4 Expected abuse and cost at those limits

- **Ceiling on farm output:** 300 sandboxes × 10 inboxes is 3,000 single-site inboxes a day globally, and **at most 20 accounts a day on any one target site** (600 a month). That's small next to what a farm needs, and far less than free temp-mail APIs give.
- **To saturate the global cap**, an attacker needs at least 75 distinct /64s, spread over at least 30 /48s, and at least 5 ASNs. That's cheap with residential proxies. The effect is to deny the shortcut to legitimate users for a day, not to onboarding.
- **Cost if fully saturated, on Paid:**
  - 3,000 inboxes × 10 messages is 30k messages a day, or 0.9M a month.
  - CPU: about 23 ms each is about 21M CPU-ms, inside the included 30M.
  - D1 writes: about 8 each is about 7.2M a month, plus about 0.3M of rate rows. Inside the included 50M.
  - R2: $0, because bodies are discarded.
  - Requests: about 0.9M inbound plus polls, inside the included 10M.
  - **About $0 above the $5 base.** At 10× the caps, about $10–15 a month.
  - On Workers Free, 30k × 8 writes is 240k a day, more than the 100k limit, and D1 would block. That's why `SANDBOX_MODE` defaults to `off` for self-hosters.
- **Reputation:** we expect `TRY_DOMAIN` to be listed eventually. When it is, the tool's `ignored` or timeout responses for unclaimed inboxes add: "This site may block trial addresses; approve to get an @shellmail.ai address."
  - Trial accounts on real sites stay bound to the trial address. Say so in the tool description: "Use trial inboxes for testing; approve before creating accounts you'll keep."

---

## 7. Tests that would prove the abuse controls

These are Vitest on the local Worker (existing harness), unless marked. IPs are set through `CF-Connecting-IP`, and ASN and country through `new Request(url, {cf: {...}})`. That `cf` init is supported by the workers test pool (inferred; confirm in T0).

**Gate (5.1)**
1. `POST /v2/owners` with `x@shellmail.ai`, `x@sub.shellmail.ai`, `x@<TRY_DOMAIN>` or `unclaimed+own_x@unclaimed.invalid` returns `400 invalid_email`, and the mailer receives **0** sends.
2. **Recursive signup is closed, end to end.** An owner's agent creates an inbox and passes its address to `POST /v2/owners`: refused. Then the 5.4 demo-sender rule is checked separately: simulated `noreply@shellmail.ai` mail to a demo inbox is rejected.
3. `a.b+x@gmail.com` and `ab@gmail.com` share one rate bucket. The 6th code request in an hour across the variants returns 429.
4. Two IPv6 addresses in the same /64 share a bucket, and different /64s in one /48 share the wide bucket. `SELECT key FROM rate_events` contains no substring of either IP.
5. The global owner-mail budget: the 81st send in a day returns `503 mailer_busy`, and the memory mailer saw exactly 80.
6. The 21st `POST /v2/tokens` in an hour returns 429, and the 51st live token is refused.

**Device flow (5.3)**
7. `/v2/start` returns a session; `poll` returns `pending`; after approval through `POST /go/link/:token`, `poll` returns `approved` with the **same** token as `demo.agent_token`. The response bodies of `/v2/start` and `poll` never contain `smo_` (regex scan).
8. A `GET /go/link/:token` alone (mail-scanner prefetch) does not approve: status stays `pending`.
9. **Approving with an existing owner's email** leaves `owner_key_hash` unchanged (the old owner key still authenticates). The token's `owner_id` becomes that owner, and no owner key appears in the HTML.
10. Approving with a new email turns the unclaimed owner into a verified one. The owner key is shown once in the HTML and is absent on reload.
11. Deny revokes the token: `401` on the next call, and the demo owner is purged on the next retention run.
12. A session older than 72 h polls `410 session_expired`, and its user_code page returns 404.
13. user_code brute force: the 11th bad approve attempt in a day for a code is refused. Codes use only the RFC 8628 alphabet.
14. `/v2/start` with an `email` sends **no** mail until the page is submitted with a passing Turnstile token (a stubbed verifier, both pass and fail cases).

**Unclaimed tier (5.4–5.5)**
15. The policy matrix covers every route × {verified, unclaimed}. An unclaimed token on any route without `unclaimed:true` returns `403 claim_required`. Adding a route without declaring it keeps it closed (an existing-style meta-test).
16. Demo inbound:
    - `demo@DOMAIN`, verified: stored, and `wait_for_code` returns the code.
    - `demo@DOMAIN` unverified (forged): rejected.
    - Any other sender, even verified: rejected with `setReject`.
    - A 65 KB message: rejected.
    - The 4th message: rejected.
    - R2 holds **0** objects for the inbox.
17. Stage A unclaimed `POST /v2/inboxes` returns `403 claim_required`.
18. Retention: 72 h after creation, the unclaimed owner, token, inboxes, audit rows and session are all gone, while verified owners created at the same time are untouched.
19. The `/v2/start` limits: the 4th per IP bucket in an hour returns 429, and the 31st per /48 in a day returns 429. When the global demo cap is reached, the session is still created with `demo: null`.

**Stage B (behind `SANDBOX_MODE=open`; run in CI even while it's off)**
20. **The per-site cap:** 20 unclaimed inboxes with `for=acme.com` across 20 different IPs succeed; the 21st returns `429 site_busy`; `for=other.com` still succeeds; a verified owner's `for=acme.com` is unaffected.
21. `for` missing on an unclaimed token returns `400 for_required`. `keep:true` returns `keep_not_allowed`, and `ttl:"2h"` returns `ttl_too_long`.
22. The lifetime creation cap: create and delete 10 inboxes, then the 11th returns `429 too_many_inboxes`, even with 0 live.
23. Inbound to an unclaimed Stage B inbox: verified mail from the anchor site is accepted; verified mail from another site and unverified mail are permanently rejected and not stored; the 11th message is rejected; R2 holds 0 objects.
24. The global cap and fallback: after 300 sandboxes in a day, `POST /v2/sandbox` returns `429 sandbox_busy` with `next_step` pointing to `/v2/start`. A client test checks that the MCP server falls back to the device flow.
25. Kill switch: set `SANDBOX_MODE=demo` in the settings row. Within one cache period, unclaimed `POST /v2/inboxes` returns 403 and inbound to existing Stage B inboxes is rejected.
26. **Load test** (staging, scripted, manual before turning on): 1,000 `POST /v2/sandbox` from 50 synthetic buckets. Check that total accepted ≤ 300 and per bucket ≤ 4. Read D1 rows written from `meta` and assert fewer than 15 per created sandbox.

**Monitoring (CI cron, daily)**
- **T20 blocklist monitor.** Fetch the three public lists named in §1 and fail the job if `DOMAIN` appears; post a notice if `TRY_DOMAIN` appears.
- **Funnel sanity.** Alert if `start_created` is more than 50× the 7-day median, which suggests scripted abuse.

---

## 8. Effort

| Work | Days |
|---|---|
| Gate fixes (5.1) + tests 1–6 | 0.5 |
| Migration, device flow, `/go` pages with Turnstile, approve and merge path + tests 7–14 | 2 |
| Demo inbox, policy tier, retention step + tests 15–19 | 1 |
| Funnel counters, privacy note, client changes (MCP/plugin first) | 0.5–1 |
| **Stage A total** | **about 4–4.5** |
| Stage B (code paths + tests 20–26), built behind the flag | 1.5 |

This replaces the plugin design's §5.1 estimate of 1.5–2 days for `POST /v2/sandbox`. The plugin's first-run behaviour (§3.2 there) changes from "unclaimed sandbox token" to "demo inbox + device-flow link". Its `claim` CLI becomes `openclaw shellmail approve`, which opens `verify_url`.

## 9. Spec amendments needed

- **§4 "Becoming an owner":** add the device flow and the unclaimed tier. "The owner key is shown only to the human in a browser or CLI, never in a tool result."
- **§7:** add `owners.tier`, `unclaimed_expires_at`, `origin_client`, `start_sessions` and `funnel_daily`.
- **§9:** add `POST /v2/start`, `POST /v2/start/poll`, `/go/*` and `POST /v2/demo/send`.
- **§10:** add the error codes `claim_required`, `session_expired`, `session_denied`, `mailer_busy`, `site_busy` (B), `sandbox_busy` (B) and `for_required` (B).
- **§15:** this resolves the open question on agent-first setup, where the code goes to the human's email.

## 10. Open questions

1. Do we keep Microsoft-sent codes unverified? It matters more once real humans test on Outlook-heavy sites (follow-ups, sender verification).
2. Which domain becomes `TRY_DOMAIN`? It needs a clearly ShellMail-branded but separate registrable name; registering it is the owner's call.
3. Should approval also offer the profile choice from spec §4 ("What will your agent use email for?") on the web page? Recommended: yes, since the page is the natural place for it.
4. Is hosted on Resend Free or Pro? The answer sets `OWNER_MAIL_DAILY_CAP`.

---

## 11. Plain-language recommendation (for the founder)

Don't hand out anonymous inboxes yet. Make signup feel like no signup.

When an agent first uses ShellMail, it gets a practice inbox right away. A test code arrives within seconds, so everyone can see it works. To use it on real websites, the agent sends you one link. You click it and approve, and that's it. You don't copy codes or set anything up, and the link stays valid for three days if you're away.

Why not fully anonymous? Our whole value is that websites accept shellmail.ai addresses. If spammers use free anonymous ShellMail inboxes to mass-create accounts, sites will add our domain to "disposable email" blocklists. Then every real customer's agent breaks, and that's very hard to undo. AgentMail is getting away with it so far, but that's luck, not proof.

This plan also closes a gap we found: today, someone could use ShellMail addresses to make endless ShellMail accounts.

It's about four days of work. We'll measure where people actually drop off. If the data shows the one click is what's losing people, we'll turn on a fully anonymous option. It's already designed, uses a separate throwaway domain, and has strict limits.
