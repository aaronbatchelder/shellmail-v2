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
