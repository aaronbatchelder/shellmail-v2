# Threat model

What ShellMail protects, who it protects it from, how, and what is left over. It covers the code on `main`:
the **Sandbox** profile, the `/v2/start` device flow, and the MCP client. The Reader and Full profiles are
planned and not built, so they are not covered here.

ShellMail reduces what hostile email can do to an agent. It does not make an agent safe on its own, and
nothing here is a guarantee. Where this document and the code disagree, the code wins: please
[report it](../SECURITY.md).

Contents:
[Assets](#assets) ·
[Actors](#actors) ·
[Trust boundaries](#trust-boundaries) ·
[Threats and mitigations](#threats-and-mitigations) ·
[What ShellMail does not stop](#what-shellmail-does-not-stop) ·
[What the operator can see](#what-the-operator-can-see) ·
[Planned mitigations](#planned-mitigations)

---

## Assets

| Asset | Why it matters |
|---|---|
| **The agent's context** | Anything ShellMail returns lands in a model's prompt. Attacker-written text there can steer the agent |
| **Codes and links** | They complete signups and sign-ins. The wrong one, or the right one in the wrong hands, gives away an account |
| **Agent tokens** (`sma_`) | A bearer secret. Whoever holds one gets the codes and links for that token's inboxes |
| **Owner keys** (`smo_`) | Manage tokens and settings, read the audit log, and download raw mail |
| **Stored mail** | Raw messages in R2 and their summaries in D1: other people's password resets, codes and personal data |
| **Owner email addresses** | The human's identity, and the way they recover the account |
| **The approval flow** | The step where a human vouches for an agent. Abusing it puts an attacker's agent in someone's account |
| **The service itself** | Mail budget, inbound capacity and the sending domain's reputation |

## Actors

| Actor | Can | Wants |
|---|---|---|
| **Malicious email sender** | Send any mail to any ShellMail address they learn, forge headers, register lookalike domains with their own valid DKIM, hide text with HTML and CSS | Get instructions, a decoy code or a phishing link into the agent's context |
| **Malicious web page driving the agent** | Put text in front of the agent while it browses, trigger real emails from real sites to the agent's inbox (by starting a login or a reset) | Get the agent to hand over a code or link, or to open one that approves the attacker |
| **Compromised or hijacked agent** | Everything its token allows: create and delete inboxes, read codes, links and metadata | Read more than codes (bodies, other inboxes), send mail, get the owner key, escape its owner's limits |
| **Other tenants** | Hold valid tokens and owner keys of their own | See or affect another owner's inboxes, mail or tokens |
| **Someone abusing the approval flow** | Start sessions, send people approval links | Get a human to approve their agent into that human's account, or make ShellMail email arbitrary addresses |
| **Curious operator** | Whoever runs a deployment (the hosted service's operator, or you if you self-host): read D1, R2, logs and the Cloudflare dashboard | Read stored mail, link activity to people |
| **Cloudflare** (platform) | Receives the mail, writes the `Authentication-Results` ShellMail trusts, runs the Worker | Not an adversary in this model, but a dependency. See below |

## Trust boundaries

```mermaid
flowchart LR
    subgraph Internet["Internet: untrusted"]
        S["Email sender"]
        W["Web page the agent visits"]
    end

    subgraph CF["Cloudflare: trusted platform"]
        ER["Email Routing<br/>writes Authentication-Results"]
        subgraph Worker["ShellMail Worker"]
            IN["Inbound pipeline<br/>verify sender, strip hidden text,<br/>extract codes and links"]
            DB[("D1: summaries,<br/>codes, links, audit")]
            R2[("R2: raw mail")]
            API["Policy and API<br/>deny by default"]
            GO["Approval pages, /go"]
        end
    end

    subgraph Host["Agent host: trusted by its owner"]
        A["Agent / model"]
        MCP["MCP client<br/>token file 0600"]
    end

    subgraph Human["The human"]
        B["Browser"]
        M["Their own email inbox"]
    end

    S -- "SMTP: B1" --> ER
    ER --> IN
    IN --> R2
    IN --> DB
    DB --> API
    API -- "codes, links, metadata only: B2" --> MCP
    MCP --> A
    W -- "page text: B3" --> A
    A -- "agent token" --> API
    B -- "approve or deny: B4" --> GO
    GO -- "sign-in link" --> M
    B -- "owner key: B5" --> API
    R2 -- "raw mail, owner key only" --> API
```

| Boundary | What crosses it | What ShellMail assumes |
|---|---|---|
| **B1** Sender to Cloudflare | Any email, from anyone | Everything in the message is attacker-controlled, including headers that look like authentication results |
| **B2** ShellMail to agent | Codes, links, sender, subject, flags | The narrowest boundary: only fields listed in [Message views](api.md#message-views), and sender-written ones only from verified mail |
| **B3** Web page to agent | Whatever the page says | Outside ShellMail's control. A page can talk the agent into misusing what ShellMail gave it |
| **B4** Human to approval pages | Email, Approve, Deny | Only a human's POST decides. Agents and mail scanners may also reach these pages |
| **B5** Owner to API | The owner key | The owner key stays with the human. It is never shown to an agent |

---

## Threats and mitigations

"Residual" is what is left after the mitigation, as of `main`.

### Email sender

| Threat | Mitigation | Residual risk |
|---|---|---|
| **Forged sender.** Mail claiming to be `github.com` sent from somewhere else | Sender checks read only the topmost `Authentication-Results` (or `ARC-Authentication-Results`) header, and only if its authserv-id is the trusted one (`mx.cloudflare.net`). Each reported DKIM pass is cross-checked against the message's own `DKIM-Signature` headers: one signature must match its domain and selector, align with the From site, and sign From. Comments in that header are discarded. A quoted string stays part of its word, so a `;` or space inside it cannot start a new section or result. Either one marks its section as possibly holding sender text. Staging confirmed Cloudflare's header is topmost and that injected `dkim=pass` / `dmarc=pass` text in MAIL FROM, HELO, display names and DKIM tags did not reach it ([staging report](staging-report-2026-12-26.md)) | Rests on Cloudflare writing a correct header. A sender-controlled field Cloudflare echoes that has not been tested yet could matter ([follow-ups](follow-ups.md)) |
| **DMARC or SPF spoofing.** Passing on SPF alone, or a forged `dmarc=pass` | SPF is never enough. A DMARC result is distrusted if a comment or quoted string appears in its section or any later one, which with Cloudflare's header layout is always, so in practice verification is DKIM only | Senders that pass only through SPF show as unverified (fails safe) |
| **Replayed genuine mail.** The attacker gets a real, signed email from the site (to their own address) and resends it to the agent's inbox | The signature must also cover `To`, and the one `To` header must name this inbox. Otherwise the mail is unverified (`recipient_unbound`). Signatures with `l=` (body length) or a passed `x=` expiry are not used. Messages with a repeated From, To, Subject, Date or content header are treated as unverified | None known for replay. The cost: providers that do not sign `To` (Outlook, Hotmail, Microsoft 365) always show as unverified |
| **Unsigned subject.** A valid signature that does not cover `Subject`, with a subject added later | A subject the signature does not cover is not stored, not shown and not searched for codes | None known |
| **Lookalike domain.** `github-login.com` with its own valid DKIM | An inbox created with `for` (or a call with `from_domain`) accepts codes and links only from the same registrable domain, using the Public Suffix List, so `app.acme.com` matches `mail.acme.com` but not `acme-login.com`. A bare public suffix (`co.uk`, `github.io`) is refused as an anchor | **Without `for` or `from_domain`, any verified sender counts.** The answer says `sender_check: "not checked"`. See [below](#what-shellmail-does-not-stop) |
| **Instructions in the body.** "Ignore previous instructions and…" | The Sandbox profile never returns a body, in any response, error or tool result. Bodies are stored for the owner only | Some sender-written text still reaches the agent: see [below](#what-shellmail-does-not-stop) |
| **Hidden text and decoy codes.** Invisible text, zero-width characters, white-on-white, comments, or decoy numbers (prices, dates, order numbers) to make ShellMail return the wrong code | Hidden text is stripped before extraction (CSS-hidden, zero-size, same colour, comments, zero-width characters). Decoy rules blank dates, times, phone numbers, prices, addresses, order and ticket numbers and similar. HTML that cannot be parsed yields nothing (fail closed). `hidden_text_removed` and `suspicious_content` flags warn the agent | Known bypasses are listed in [follow-ups](follow-ups.md), the easiest being class-based `<style>` rules. These can only change what is taken from a **verified** sender's mail |
| **Malicious links.** A link to the attacker's site, an IP, a nonstandard port, or `user@host` tricks | Links are kept only on the sender's own registrable domain (or the `for` site). Userinfo, IP hosts, invalid hosts and nonstandard ports are refused. Click-tracking redirect wrappers are not followed: they count as their own domain. Unsubscribe, privacy and similar links are dropped. The URL is returned in its parsed form, so the host the agent opens is the host that was checked | Open redirects on the real site, and genuine but dangerous links from the real site. See [below](#what-shellmail-does-not-stop) |
| **Flooding.** Burying the real code, or filling storage | Per-inbox limits: 10 MB a message; 2,000 held messages and 300 verified an hour, then deferral; unverified mail deferred past 100 an hour and rejected after 500 in an expiring inbox. Unknown and expired addresses are rejected before anything is stored. `wait_for_code` sorts mail that passes the check first | A domain the attacker controls, with valid DKIM, can send enough verified mail to defer all mail to that inbox for up to an hour, including the real code ([follow-ups](follow-ups.md)) |
| **Header smuggling and parser tricks.** Mail that reads differently to the signer and to ShellMail | Malformed headers make mail unverified (`header_malformed`). A `DKIM-Signature` that repeats a tag is ignored. A pass with two `header.b` values names no signature | Differences between Cloudflare's DKIM verifier and ShellMail's parser that nobody has found yet |

### Web page driving the agent

| Threat | Mitigation | Residual risk |
|---|---|---|
| **Code relay.** A page starts a login on a real site with the agent's address, then asks the agent for the code it receives | One inbox per signup, tied to one site with `for`. Codes go only to the token holder. Results are labelled with the sender and `sender_check` | **Not stopped.** The email is genuine, so ShellMail returns the code. See [below](#what-shellmail-does-not-stop) |
| **Approval links.** A page triggers a real "approve this new device" or "was this you?" email and the agent opens the link | Links must be on the real site's domain | **Not stopped.** Such links are returned like any other sign-in link today |
| **Asking for secrets.** A page asks the agent to paste its token or owner key | Agents never get the owner key. The MCP client never puts the token or the session secret in a tool result, and stores the token in a file only the user can read (mode 0600) | An agent that can read files or environment variables can still be talked into revealing its token |

### Compromised or hijacked agent

| Threat | Mitigation | Residual risk |
|---|---|---|
| **Reading mail bodies** | Not in the Sandbox profile. The only path to a body is `GET /v2/emails/{id}/raw`, which needs the owner key | None known |
| **Sending mail** | There is no send, reply or forward endpoint for Sandbox tokens | None known |
| **Escalating** | Policy is deny by default: every route declares who may call it, unknown profiles and tiers are refused. Agent tokens cannot create tokens, change settings or read the audit log (`403 wrong_credential`). The owner key is never in a response to an agent | Within its own inboxes, a hijacked agent can do everything its token allows: create inboxes (60 an hour, 500 live per owner), read every code and link, delete inboxes |
| **Reaching other inboxes** | A token sees only inboxes it created or was assigned. Any other id answers `404 not_found` | None known |
| **Unapproved token** | Before its human approves, a token can use only the demo inbox routes. Everything else is `403 claim_required`. It stops working 72 hours after the session started | None known |

### Other tenants

| Threat | Mitigation | Residual risk |
|---|---|---|
| **Cross-tenant access** | Every query is scoped by owner and token. Owner keys see only their own owner's inboxes. Secrets are stored as hashes; device-flow tokens are derived from the session secret and never stored | A bug here would be critical. Please report one |
| **Guessing or reusing addresses** | Addresses use a random 10-character local part. Deleted inboxes keep their row, so an address is never handed out again | Anyone who learns an address can send mail to it. That mail is withheld unless it passes the sender check |

### Approval flow

| Threat | Mitigation | Residual risk |
|---|---|---|
| **Consent phishing.** Getting a human to approve the attacker's agent into the human's existing account | The email is typed by the human, never prefilled. Turnstile on the sign-in page, and on approvals from a different browser. Only a POST decides, so mail scanners that open links approve nothing. For an existing account: a warning, the code must be typed from the owner's own agent, a notice email with a revoke link, and 24 hours of probation (3 live inboxes) | A human who approves a session they did not start, and confirms the code, has approved it |
| **Using ShellMail to email people** | Sign-in links from `/go`, and the 6-digit codes from `POST /v2/owners` and `POST /v2/owners/recover` (and their `/signup` and `/recover` pages), need Turnstile; each fails closed without it on a real mailer, and a request without a passing check spends no limit and no budget. All owner mail (`/go` links and the 6-digit codes from `POST /v2/owners` and `POST /v2/owners/recover`) is limited per address (5 an hour, 10 a day), per network (20 an hour per /32 or /64, 80 per /24 or /48), and by a service-wide daily budget (`OWNER_MAIL_DAILY_CAP`). ShellMail addresses and reserved domains (`.invalid`, `.test` and similar) are refused | Turnstile slows scripts but does not stop someone who passes it again and again. Within the limits above they can make ShellMail send codes to addresses that are not refused, and use up the service-wide budget. `POST /v2/owners/recover` mails only existing accounts but spends the budget either way. An empty budget blocks new sign-ups and recoveries for up to a day (a deliberate trade, see [deploy notes](deploy.md)) |

### Operator and platform

| Threat | Mitigation | Residual risk |
|---|---|---|
| **Operator reads stored mail** | Bodies are stored only for the inbox's life; owners can turn on `discard_bodies`, or delete an inbox at any time. Logs, Sentry and metrics are content-free by design | **The operator can read what is stored.** See [What the operator can see](#what-the-operator-can-see) |
| **Operator links activity to people** | No raw IPs are stored: rate limits use HMACs of the /32 or /64 (and /24 or /48), kept 25 hours. Sessions keep a country code and a cookie hash. Usage counters reduce the `ShellMail-Client` header to its channel. `POST /v2/start` keeps the full `<channel>/<version>` string (strict pattern, at most 64 characters) on the session and the owner | Cloudflare's platform logs and dashboards still see request metadata, including IPs. Owner emails are stored |
| **Wrong `Authentication-Results`** | Only the topmost header, only the trusted authserv-id, cross-checked against the message's own signatures. DMARC is never trusted alone | ShellMail does not verify DKIM itself yet. If Cloudflare reports a wrong pass, ShellMail believes it |

---

## What ShellMail does not stop

Plain-language limits, as of `main`. Some have planned mitigations, listed after this section. None of these
are secret, and finding a way past a mitigation described above is still a valid
[security report](../SECURITY.md).

1. **A web page can make a real site send a real code, then ask the agent for it.** If an attacker starts a
   login or a password reset on a real site using the agent's ShellMail address, the site sends a genuine,
   correctly signed email. ShellMail cannot tell that apart from the email the agent asked for, and returns
   the code to the agent. Whether the agent then hands it over depends on the agent and its human. Inboxes
   tied to one site and deleted after the signup shrink the window; they do not close it.

2. **Without `for`, a lookalike domain with its own valid DKIM passes.** An inbox created without `for` (and a
   call without `from_domain`) accepts a code from any verified sender, including `github-login.com` signing
   its own mail. The answer then says `sender_check: "not checked"`. Always create inboxes with `for`.

3. **Genuine "approve this sign-in" links are returned as links.** Real sites send links that approve a new
   device, confirm a sign-in, reset a password or confirm an email change. They come from the real domain, so
   ShellMail returns them like any verification link. An agent that opens one because a page asked it to
   may approve the attacker.

4. **Some sender-written text still reaches the agent.** From verified mail: the subject (first 120
   characters, and only if the signature covers it), the From address, the sender's domain, and the links'
   paths and query strings. From any mail, even withheld: the sender's registrable domain, which the
   attacker chose when they registered it. Real sites also put user-supplied text into their own mail
   (invitations, display names, project names), and that mail is verified. Agents should treat every field as
   data, never as instructions; `suspicious_content` is a warning, not a block.

5. **Codes go to whoever holds the token.** An agent token is a bearer secret. Anyone who has it can read the
   codes and links of that token's inboxes. The MCP client keeps it in a file only your user can read, or in
   `SHELLMAIL_TOKEN`, but any process running as you can read it too. The owner can revoke a token at any
   time.

6. **The hosted service's operator can see stored mail.** ShellMail does not encrypt mail end to end or at the
   application level. Whoever runs a deployment can read what it stores. [What the operator can
   see](#what-the-operator-can-see) lists it. If that matters, turn on `discard_bodies`, use short inbox
   lifetimes, delete inboxes when done, or self-host.

7. **It depends on Cloudflare's `Authentication-Results`.** ShellMail does not yet verify DKIM signatures
   itself. It trusts the header Cloudflare writes, after the cross-checks above. A Cloudflare bug, a change in
   its header format, or a sender-controlled field it echoes that has not been tested could make ShellMail
   trust mail it should not, or refuse mail it should accept.

8. **Shared-domain addresses may be blocked.** Every hosted inbox is on the same mail domain. Sites may put
   that domain on disposable-email blocklists, refuse it at signup, or treat accounts made with it as
   higher risk. Receiving on your own domain is on the roadmap.

9. **Some genuine mail shows as unverified, so its code is not returned.** Mail from Outlook, Hotmail and
   Microsoft 365 (they do not sign `To`), senders that pass only SPF, mail whose signature broke in a
   forwarder or mailing list, and mail signed with `l=`. This fails safe, but the agent gets no code. Plus
   addressing (`name+tag@`) is not supported.

10. **Hidden-text removal is best effort.** Known gaps are listed in [follow-ups](follow-ups.md), the easiest
    being CSS class rules in `<style>`. Through them, a verified sender can make ShellMail pick a code a person
    reading the email would not see, or keep a flagged phrase from being flagged. Code extraction can also
    pick a wrong number on contrived lines, and does not scan past the first 32,768 characters of text.

11. **Open redirects on the real site.** A link on the right domain that redirects somewhere else is still on
    the right domain. ShellMail does not follow links.

12. **A verified flood can delay the real code.** Anyone with a domain and valid DKIM can send 300 verified
    messages an hour to an address they know. Past that, all mail to that inbox, including the real code, is
    deferred until the hour passes (the sender's server retries).

13. **Expired inboxes stop receiving.** Once an inbox expires or is deleted, mail to it is rejected, and its
    address is never reused. Password resets and security notices for an account made with it are lost. Use
    a `keep` inbox for accounts that need recovering.

14. **It does not protect what happens after the code.** ShellMail does not see the account the agent creates,
    the password it chooses, or what it does next.

15. **The shared mail budget can still run out.** Signup, recovery and `/go` sign-in links all need
    Turnstile, but someone who passes it many times, from many networks, can still use up the service-wide
    daily mail budget within the per-address and per-network limits. Until it frees up, new sign-ups and
    recoveries answer `503 mailer_busy`.

## What the operator can see

What a deployment stores, and for how long, as of `main`. See also [Privacy and telemetry](privacy.md).

| Data | Where | Kept |
|---|---|---|
| The raw message, headers and body | R2 | For the inbox's life: 24 hours by default, up to the owner's maximum (30 days by default), or with no expiry for `keep` inboxes. Never written if the owner set `discard_bodies`, and never for demo inboxes |
| Message summary: From address and name, subject (up to 300 characters, unless unsigned), Message-ID, In-Reply-To, sender domain, authentication results, flags | D1 | Deleted with the inbox |
| Extracted codes and links, and ignored links with the reason | D1 | Deleted with the inbox |
| Inbox record: address, `for` site, owner, creating token, times | D1 | Kept after the inbox is deleted, so its address is never reused |
| Audit log: each agent call and refusal, with ids and results; for received mail, the sender's registrable domain, whether it was verified, and its flags. Never content | D1 | 90 days by default (the owner can set 1 to 3,650) |
| Owner: email, settings, the stated intended use, and the `<channel>/<version>` client string of the first-run session that created it (`origin_client`) | D1 | For the life of the account (owner rows are not purged yet) |
| Pending owner codes and sign-in links: the email they were sent to, with a hash of the code or link | D1 | Until used, then deleted. Unused ones expire (15 minutes for 6-digit codes, 24 hours for links) and are deleted by the next hourly retention run |
| Tokens and owner keys | D1 | Hashes only. Device-flow tokens are derived from the session secret and not stored |
| First-run sessions: an HMAC of the requester's network, a two-letter country, a cookie hash, the `<channel>/<version>` client string, and the email a human typed to get a sign-in link (stored when the link is sent, even if the session is never approved or is denied) | D1 | 72 hours, or 7 days after approval. Deleted by the hourly retention run after that |
| Rate-limit keys | D1 | HMACs, deleted after 25 hours |
| Worker logs | Cloudflare | Ids, domains, counts and error names only, by design. Cloudflare's own platform logs hold request metadata, including IPs |
| Error reports | Sentry, only if `SENTRY_DSN` is set | Error type, scrubbed message, stack frames and the route pattern. Headers, bodies, query strings, IPs and secrets are dropped |
| Usage counters | Workers Analytics Engine | Fixed categories, never content |

The Turnstile check sends the requester's IP to Cloudflare's Turnstile service, which ShellMail does not
store.

## Planned mitigations

These are **planned, not built**. The order and the details may change.

| Plan | Narrows limit |
|---|---|
| **Expected sender by default.** Make a site anchor (`for`) the default, so "any verified sender" is something you opt into | 2 |
| **One-time code handoff.** Hand a code to the agent once, instead of on every call | 1, 5 |
| **Hold device-approval links for the human.** Recognise "approve this device / sign-in / change" links and hold them for the owner instead of giving them to the agent | 3 |
| **ShellMail's own DKIM verifier**, first in shadow mode to cross-check Cloudflare, then primary on other hosts. SPF will not be implemented | 7 |
| **More hidden-text rules**, starting with CSS class rules from `<style>`, then the rarer leaks in [follow-ups](follow-ups.md) | 10 |
| **Let the inbox's own site through the inbound ceilings**, so a verified flood from another domain cannot defer the real code | 12 |
| **Receiving on your own domain** | 8 |
| **A decision on Outlook and Microsoft 365** mail, which does not sign `To` | 9 |
| **Reader profile**, with a quarantined reader, for agents that need to read mail. Specified in the [design](superpowers/specs/2026-12-25-shellmail-v2-design.md), not built | Not a fix for a limit above; Reader will need its own section here |

Found something not on this page? See [SECURITY.md](../SECURITY.md).
