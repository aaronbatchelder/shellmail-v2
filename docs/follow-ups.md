# Follow-ups (not blocking phase 1)

Collected from task reviews on branch `phase-1-sandbox-core`.

## Hidden text (src/inbound/hidden-text.ts)
- Apply simple `.class` hiding rules from `<style>` (outside @media/@keyframes) to elements with that class; today they only set `styleRulesHide`. This is the easiest remaining bypass.
- Rare leaks: `visibility:collapse`, closed `<details>`, zero-size `<svg>`, MathML annotations, offsets between -999 and -500px, dark background on a zero-height box.
- Rare drops: white text whose dark background comes only from a class; text after `<b><div>…</b>…</div>`.
- Missing separators after `</span></div>` and `</html>`.

## Sender verification (src/inbound/auth-results.ts)
- Staging (2026-12-26) confirmed: authserv-id `mx.cloudflare.net`; Cloudflare's own Authentication-Results and ARC-Authentication-Results are always topmost; MAIL FROM, HELO and From-display-name injections are cleaned; `;`, `(` and `"` in DKIM-Signature `d=`, `s=` and `i=` tags are not echoed (see the staging report). Still open: any other sender-controlled field Cloudflare echoes before `dmarc=`.
- Phase 4: Own DKIM verifier in shadow mode (cross-check Cloudflare), primary on non-Cloudflare hosts; never implement SPF.
- Product decision pending: Outlook, Hotmail and Microsoft 365 do not sign `To` in DKIM, so their mail is always `recipient_unbound` and shows as unverified. Deliberately strict until decided.

## Owner settings
- Code extraction: colon-rule wrong codes on contrived lines ("postal district: 94107", "valid for: 1440"); consider a labelled-number decoy family (see Task 9 review). Codes after 32k chars of body text are not scanned.

## Inbound (src/inbound/handler.ts)
- Duplicate delivery of an already-accepted message creates a second row. If deduping: scope to inbox + Message-ID, never match a missing id, and only drop when the stored row has the same sender_domain and sender_verified (so a forged pre-send with the expected Message-ID can't suppress the real mail).
- Plus-addressing (`name+tag@`) is not supported; addresses are matched exactly. Generated addresses must stay lowercase without `+`. Keep Email Routing subaddressing disabled, or strip the tag only after an exact match fails.
- Task 16: confirm a thrown email handler yields a temporary 4xx in practice.
- Keep inboxes: evict oldest messages beyond a cap (phase 2, migrated v1 addresses). Until then the 2,000-message ceiling defers all further mail to a full keep inbox, so it stops receiving until it is deleted.

## Domains and listing
- `tldts` bundles the Public Suffix List; upgrade it routinely so new suffixes are covered.
- On any `tldts` upgrade, recompute `messages.sender_site` (backfill job): rows are frozen at ingest.
- Bare PSL private-section domains (e.g. `supabase.co`) are refused as `for` anchors (`www.supabase.co` is accepted as its own site); make the error message say why.
- `list_emails` with `after` sorts in a temporary B-tree; time it under a large flood and add an index on (inbox_id, rowid) semantics if needed.
- Inbound ceilings: run the 2,000/300 ceiling check after the sender summary and let verified mail from the inbox's own anchor site through, so a verified flood can't defer the real code (still before storing).
- Staging finding: Cloudflare always writes comments after `dmarc=`, so DMARC is never trusted (fails safe; senders that pass only through SPF show as unverified). Keep the rule until every sender-controlled field written before `dmarc=` has been tested; the DKIM-tag tests so far show Cloudflare does not echo injected text (see the staging report). If relaxed, allow comments only after the DMARC result's own property list, and add a test with a forged `dmarc=pass` inside a DKIM tag.
- Staging finding: inbound CPU 8–23 ms per message; profile before recommending Workers Free (10 ms).

## Launch surfaces (from shellmail.ai, 2026-12-26)
- Site links: Features, API, CLI, Status (`/health`), Documentation (`llms.txt`), TypeScript SDK, MCP Server, ClawHub skill, GitHub (v1 repo). Each needs a v2 equivalent at cutover.
- Privacy and Terms links on shellmail.ai currently point to `#`. Real pages are needed before launch (the LLC should own them).
- npm packages are published by the `shellmail` npm account; publishing 2.0.0 needs the owner's access.

## Owner signup gate (proposal 5.1)
- Rate-limit identity folds Gmail dots and `+tag`s, but owners are still keyed by the address as written, so one mailbox can hold several owner accounts (`ab@gmail.com`, `a.b@gmail.com`). Decide whether signup should refuse a second owner with the same identity.
- The owner-mail budget is one global bucket: one requester spread over many /48s (or many IPv4 /24s) can still use it up and lock out real signups for up to a day. That is the intended trade (a busy 503 instead of a Resend bill or block). Turnstile on signup, recovery and `/go` narrows it to requesters who pass the check each time. Watch for `mailer_busy` in logs.
- Rate-limit order: each passing check records its event before the next check runs, so a request refused by a later check (wide IP bucket, per-email, mail budget, live-token cap) still spends the earlier ones. Same as before this change; tighten only if it matters.
- Still open from 5.1's neighbours: `verifyOwner` on an existing email rotates the owner key (recovery semantics), and retention never purges `owners` rows.

## Handing codes over once (launch safety, migration 0013)
- A response lost in transit is not repeated unless the client sent a `retry_key` and retries within 10 seconds (the MCP client does, once, on a network error). Other clients must ask the site to resend.
- The window (`CODE_GRACE_MINUTES`, 15) narrows, but does not close, the case of a page that tricks the agent: within the window, a code the page caused a real site to send is still handed over once. Together with `for` the site must also be the inbox's own site.
- `requested` is decided at arrival from `last_wait_at`. A wait that starts at the same moment as a delivery is covered by also counting mail received after the call started.
- Older undelivered codes are `superseded` by arrival order (rowid), not by `received_at`.
- Two clocks: "arrived during this call" compares the message's `received_at` (stamped by the inbound Worker) with the call's start (stamped by the API Worker). Both are Cloudflare's clock, but skew between isolates of a few milliseconds could let mail that arrived just before the call count as during it, or the reverse. Harmless in practice: such mail is also within the window opened by the call's own `last_wait_at` unless the window is shorter than the skew.

## Mail held for the owner (launch safety, migration 0014, src/inbound/holds.ts)
- Deterministic English phrases and link paths only. Mail in other languages, or worded in a way the table does not know, is not held: the codes/links in it are still handed over (once, while waiting, from the inbox's own site).
- Leans towards holding. Rules are strong or weak. Strong ones (reset your password, someone is trying to sign in, new or unusual sign-in, account recovery, 2FA disabled, any access grant) always hold. Weak ones, which signup mail also uses ("change your password", "was this you?", "verify it's you", email change wording), are ignored in the body only when their own sentence says signup ("sign up", "create/finish creating your account", "verify/confirm your email", "welcome"), or when the subject does and that sentence has no code. A new_sign_in or access_grant match is never downgraded to sign_in. A welcome email saying "sign in to" after earlier mail from the site is held. Holds are reported once and do not stop later mail.
- A site that sends no verification mail at signup: the first mail the inbox gets from it is released as `sign_in` while the window is open, even if it is a login link someone else triggered by entering the address. The window and wait rules narrow this (the agent must be waiting, or the inbox fresh), but they do not tell the two apart.
- `sign_in` (magic link or login code) is released only when it is the first verified mail the inbox ever got from that site, delivered or not. A passwordless site therefore works for the first signup, and any later email sign-in needs the human. Two deliveries processed at the same moment could both count as "first"; rare, and the window and deliver-once rules still apply.
- "Security code" in a subject is held (account_change): it is how several large providers word sign-in codes for existing accounts, and some signup mail uses it too.
- The whole email is held, not only the matching link: a held email gives the agent no code or link at all.
- The subject is read for holding even when the sender's signature does not cover it (it is never shown); a forged unsigned subject can only cause a hold, never a release.
- Held mail is listed to the owner through `GET /v2/owner/inboxes` (20 newest per inbox), the raw download and a daily digest email (counts per site). There is no owner web page for it yet; the digest has to explain the API calls.
- Classifying with a model (Reader's monitor) could replace or back up the phrases later; it must only ever add holds.
