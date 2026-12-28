# Alert rules

Who is paged: Aaron, the only on-call person. "Page" means a push notification from the Better Stack or Sentry
phone app plus an email. "Weekly" means it shows up in the readout (`node scripts/metrics-summary.mjs`,
Mondays) and pages no one: Analytics Engine has no alerting of its own.

| # | Alert | Signal source | Threshold | Where it goes |
|---|---|---|---|---|
| 1 | Canary failing | Better Stack heartbeat. The canary Worker retries a failed check once, then pings `HEARTBEAT_URL/fail`; it pings `HEARTBEAT_URL` on success | Two failed checks in a row (one run) open an incident at once through `/fail`. A run that never pings opens one after period + grace. Staging: period 60 min, grace 75 min. Production: period 30 min, grace 35 min (until the cadence changes; grace is always at least period + 3 min, since a run takes up to about 5 minutes) | Page (Better Stack on-call: push + email) |
| 2 | Service down | Better Stack uptime monitor on `GET /health` | 2 failed checks in a row (check every 3 min, from 2+ regions); the response must be 200 and contain `"ok":true` | Page (Better Stack) |
| 3 | Error rate spike | Sentry: events from `report.error` (unexpected API errors) and uncaught errors from the email and scheduled handlers (retention catches its own step failures: rule 8) | More than 10 error events in 10 minutes, per environment: a metric alert if the plan has them, otherwise an issue alert "seen more than 10 times in 10 minutes". Plus Sentry's default "new issue" alert | Page (Sentry: push + email) |
| 4 | Signup broken (Resend send failures) | Sentry messages `mail_send_failed` and `mailer_misconfigured` from `src/mailer.ts`. Weekly: `owner_code_email` with `result` failed or misconfigured | Sentry issue alert: `mailer_misconfigured` at least once, or `mail_send_failed` at least 3 times in 15 minutes | Page (Sentry) |
| 5 | wait_for_code success below baseline | Analytics Engine `wait_for_code` with `synthetic = false` | Weekly: success rate (code + link over code + link + timeout + unreadable + no_code_found) below 80%, or more than 10 points below the 4-week average once there are 4 weeks of data | Weekly readout; Aaron opens an issue |
| 6 | Forgery spike | Analytics Engine `forgery_caught` | Weekly: more than 3 times the prior week, or 10+ when the prior week had none (the readout prints SPIKE) | Weekly readout; Aaron checks the audit log for the owners involved |
| 7 | Spend near a limit | Cloudflare billing and usage notifications; Resend usage emails (both accounts); Sentry quota emails; Better Stack plan limits | Cloudflare: 80% of the monthly budget Aaron sets (see `docs/monitoring-setup.md`). Resend and Sentry: their own quota warnings. Sentry is also capped by a per-key rate limit | Email to Aaron |
| 8 | Retention failing | Sentry message `retention_step_failed`, tagged with `step` (owner_codes, rate_events, audit or inboxes) from `src/retention.ts`; the hourly run carries on with the other steps | Sentry issue alert: `retention_step_failed` at least once. One issue per step; it recurs every hour until fixed. Per-inbox purge failures are counted in the weekly readout (Retention line, failed), not reported | Page (Sentry) |

## Notes

- Rule 1 covers the whole path: public API, Email Routing, inbound Worker, D1, `wait_for_code`, Resend.
  A failure names its step in the canary Worker's logs (`npx wrangler tail -c canary/wrangler.jsonc --env staging`):
  - `create`, `cursor`, `send`, `wait`, `match`, `heartbeat`, `config`, `internal`: a failed step, as named.
    Every request has a timeout (a wait gets its 50 s plus 15 s, anything else 15 s), so a hung step fails too.
  - `"delete_failed":true` on a passing run: the fresh inbox could not be deleted. It doesn't page (the inbox
    expires in 30 minutes); look into it if it keeps happening.
  - `untrusted`: the canary's own mail came back ignored or withheld. Sender verification or anchoring is
    broken, or the canary's Resend DKIM changed.
  - `send`: the canary's Resend account is down or its key was revoked. It doesn't tell you about signups,
    which use a different Resend account (rule 4).
  - `wait` while Resend reports the send as accepted: check the canary account's Resend suppression list. An
    address that once hard-bounced, such as a rotated-out fixed inbox, is suppressed silently from then on.
- Rules 5 and 6 are not automated in this phase. To automate them later: a scheduled Worker that runs the
  readout's SQL and pings a second Better Stack heartbeat only while the numbers are in range.
- Nothing in any alert carries email content. The heartbeat carries nothing, Sentry events are scrubbed
  (`src/sentry.ts`), and metrics are a closed vocabulary (`src/metrics.ts`).
- The status page shows two components: "API" (monitor 2, `/health`) and "Email delivery" (monitor 1, the
  canary heartbeat).
