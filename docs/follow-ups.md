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
- The owner-mail budget is one global bucket: one requester spread over many /48s (or many IPv4 /24s) can still use it up and lock out real signups for up to a day. That is the intended trade (a busy 503 instead of a Resend bill or block); the device flow and Turnstile (proposal 5.3) are the real fix. Watch for `mailer_busy` in logs.
- Rate-limit order: each passing check records its event before the next check runs, so a request refused by a later check (wide IP bucket, per-email, mail budget, live-token cap) still spends the earlier ones. Same as before this change; tighten only if it matters.
- Still open from 5.1's neighbours: `verifyOwner` on an existing email rotates the owner key (recovery semantics), and retention never purges `owners` rows.

## Phase 2 (v1 adapter, Outbound, migration)
- A keep inbox still defers all mail at 2,000 held messages. Migrated addresses keep 7 days of mail, which bounds it in practice; count-based eviction stays open (a flood could then flush real mail instead).
- `GET /api/mail/:id` parses the raw message on every read (postal-mime). Fine at v1's volume; cache the parsed text in D1 if reads grow.
- Search reaches bodies through `search_text` (first 20,000 lowercased characters of the visible text part, for Full-token keep inboxes only) and `instr`, which scans. Fine at v1's volume; move to FTS5 if search gets slow.
- `v1_reserved_names` is permanent: a name freed by a v1 user is never reusable. Revisit if a user asks for their old name back (an owner-run delete of the row).
- Webhook deliveries are one attempt with no retry queue; add Queues-based retries with the owner webhooks of phase 4.
- Resend: confirm in staging that a custom `Message-ID` header is kept (threading of replies to sent mail depends on it).
- Recover replacements: a pending replacement token is cleaned up only by a later recover, a delete, or a revoke. Add a 7-day expiry if pending rows pile up.
- Unsuspending a token after bounces is an operator SQL update (`UPDATE tokens SET send_suspended_at = NULL WHERE id = ?`); give it an owner or operator endpoint if it is ever needed twice.
- `GET /v2/emails/{id}/raw` answers `body_discarded` for mail copied from v1, which has no raw message; say "copied from v1" instead.
- Stage A: `GET /v2/me` refuses unclaimed tokens (`claim_required`). If v2 clients need to ask an unclaimed token what it may do before approval, add `unclaimed: true` to its rule and have `toolsFor` return only the demo tools for that tier.
- llms.txt mentions "content filtering" for v1; v2 has nothing by that name (it has hidden-text removal, flags and sender checks). Decide whether the phrase maps to those or needs a feature; not built in Phase 2.
- Recover misses pause recovery for everyone after 20 a day (`503 recover_busy`): someone who wants to block recovery can, for a day at a time. Move to a per-network miss budget if that is ever abused.
- Rollback R7 copies mail that reached v2 between the copy and the switch with a second export run; a v2 that keeps receiving after R6 has no such pass (it stops getting mail at the switch).
