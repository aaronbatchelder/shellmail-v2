# Follow-ups (not blocking phase 1)

Collected from task reviews on branch `phase-1-sandbox-core`.

## Hidden text (src/inbound/hidden-text.ts)
- Apply simple `.class` hiding rules from `<style>` (outside @media/@keyframes) to elements with that class; today they only set `styleRulesHide`. This is the easiest remaining bypass.
- Rare leaks: `visibility:collapse`, closed `<details>`, zero-size `<svg>`, MathML annotations, offsets between -999 and -500px, dark background on a zero-height box.
- Rare drops: white text whose dark background comes only from a class; text after `<b><div>…</b>…</div>`.
- Missing separators after `</span></div>` and `</html>`.

## Sender verification (src/inbound/auth-results.ts)
- Confirm Cloudflare's Authentication-Results format in staging (Task 16 checklist). If escaping can't be confirmed, verify DKIM inside the Worker.

## Owner settings
- Concurrent `PUT /v2/settings` can lose an update (use compare-and-set on settings_json).
- Code extraction: colon-rule wrong codes on contrived lines ("postal district: 94107", "valid for: 1440"); consider a labelled-number decoy family (see Task 9 review). Codes after 32k chars of body text are not scanned.

## Inbound (src/inbound/handler.ts)
- Duplicate delivery of an already-accepted message creates a second row. If deduping: scope to inbox + Message-ID, never match a missing id, and only drop when the stored row has the same sender_domain and sender_verified (so a forged pre-send with the expected Message-ID can't suppress the real mail).
- Plus-addressing (`name+tag@`) is not supported; addresses are matched exactly. Generated addresses must stay lowercase without `+`. Keep Email Routing subaddressing disabled, or strip the tag only after an exact match fails.
- Task 16: confirm a thrown email handler yields a temporary 4xx in practice.
- Keep inboxes: evict oldest messages beyond a cap (phase 2, migrated v1 addresses). Until then the 2,000-message ceiling defers all further mail to a full keep inbox, so it stops receiving until it is deleted.

## Domains and listing
- `tldts` bundles the Public Suffix List; upgrade it routinely so new suffixes are covered.
- Domains in the PSL private section (e.g. `supabase.co`) are refused as `for` anchors; make the error message say why.
- `list_emails` with `after` sorts in a temporary B-tree; time it under a large flood and add an index on (inbox_id, rowid) semantics if needed.
- Inbound ceilings: run the 2,000/300 ceiling check after the sender summary and let verified mail from the inbox's own anchor site through, so a verified flood can't defer the real code (still before storing).
- Staging finding: Cloudflare always writes comments after `dmarc=`, so DMARC is never trusted; relax the rule now that its escaping is confirmed (see docs/staging-report-2026-12-26.md).
- Staging finding: inbound CPU 8–23 ms per message; profile before recommending Workers Free (10 ms).
