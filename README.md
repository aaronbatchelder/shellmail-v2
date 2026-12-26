# ShellMail v2

Give your agent an inbox, not the keys to everything.

Open source, self-hostable email for AI agents, safe by default. Work in progress: v2 is a clean reimplementation (see PROVENANCE.md). The design spec lives in `docs/`; the research behind it lives in `research/`.

Licensed under Apache 2.0.

## Client header

Clients identify themselves with `ShellMail-Client: <channel>/<version>`, where the channel is one of
`clawhub-skill`, `mcp`, `cli` or `sdk` (for example `ShellMail-Client: mcp/2.0.1`). The service keeps only
the channel, to count signups, first inboxes and first codes per channel. It never keeps the version or
any other text. Requests without the header still work.

## Telemetry (self-hosted, opt-in)

A self-hosted ShellMail sends nothing anywhere unless you turn telemetry on. To help the project learn how
ShellMail is used, set `TELEMETRY` to `on` (for example `"vars": { "TELEMETRY": "on" }` in `wrangler.jsonc`).
Once a week, on the Monday cron, your Worker then sends this to `https://shellmail.ai/v2/telemetry`
(or to `TELEMETRY_URL`, if you set it):

    {"schema": 1, "version": "2.0.0", "inbox_count_bucket": 10, "profile_counts_bucketed": {"sandbox": 10, "reader": 0, "full": 0}}

Counts are rounded up to 0, 1, 10, 100, 1,000, 10,000 or 100,000. Nothing else is sent: no addresses,
domains, ids, email content, or anything about your owners or agents.

The receiving end checks this exact shape and keeps only the counts and the version. To rate-limit, it keeps
a salted hash of your Worker's outgoing IP that changes daily, for 25 hours, and never the IP itself. Many
Workers share outgoing IPs, so the totals the project sees are directional, not exact. Remove the setting
to stop.

The hosted service also counts its own usage (signups, inboxes, mail received, `wait_for_code` results,
client channels) in Workers Analytics Engine, using fixed categories only, never content. A self-hosted copy
records the same counters into your own Cloudflare account if the `METRICS` binding is present, and nothing
if you remove it.
