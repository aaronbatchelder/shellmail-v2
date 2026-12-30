# Privacy and telemetry

What ShellMail keeps, what it counts, and what a self-hosted copy sends (nothing, unless you opt in).

## First-run sessions

A session (`POST /v2/start`) holds no email until the human types one (an agent cannot supply one), no
message body, and no raw IP. It keeps only:

- an HMAC of the requester's /32 or /64 network,
- the two-letter country Cloudflare reports for the request (shown on the approval page and in the owner notice),
- a hash of the approving browser's cookie,
- the client string the agent sent, if it matches `<channel>/<version>` (see [Client header](#client-header)),
- the email the human typed, from the moment a sign-in link is sent to it, whether or not the session is
  later approved.

These live for the session's 72 hours. An approved session is kept for 7 days after approval, so a late poll
still gets its token. A pending sign-in link or 6-digit code is stored with its email and a hash of the code
until it is used or expires (24 hours for links, 15 minutes for codes).

Rate-limit keys are HMACs too and are deleted after 25 hours. An unapproved session, its unclaimed owner,
token, demo inbox and audit rows are deleted within about an hour of expiring. Only the demo inbox's random
address is kept, with nothing linking it to anyone, so that it is never issued to another inbox.

## Inboxes and owners

Mail is kept for its inbox's life (24 hours by default, up to 30 days, or until deleted for a `keep` inbox).
With `discard_bodies` on, the raw message is not stored for mail that arrives from then on. Its sender, subject, Message-ID,
authentication results and extracted codes and links are still kept for the inbox's life, and mail stored before the setting
was turned on keeps its body.

Deleting an inbox deletes its mail right away. An expired inbox's mail is deleted by the hourly retention run,
usually within about an hour of expiring. From the moment it expires, its mail can no longer be downloaded:
`GET /v2/emails/{id}/raw` answers `404`, as for an unknown id. The inbox record is kept so an address is never handed out twice; what it keeps, and for how long, is below. Owner accounts are not deleted automatically. The audit log is kept 90 days by default.

Every inbox address is random, and once given out it is never given to anyone else. To keep that promise we
keep each address forever, even after its inbox is deleted or expires. We keep nothing else with it for long.

While an inbox is live, and for 90 days after it ends (it is deleted or expires), we keep which owner made
it, so that if someone reports abuse from that address we can find who was responsible. After those 90
days we remove that link. The address stays, with only the day it was created and the day it ended (no
time of day), and nothing we keep says whose it was: not the owner, not the agent token that made it, and
not the site it was for. The owner's own audit log stops naming that inbox too, even if the owner chose to
keep their log for longer. That log is the owner's: they can read it, it expires on the schedule they chose,
and until then it still records that they created an inbox at that time, just not which one. An inbox kept
with `keep: true` has no end while it is live, so it stays linked to its owner until it ends.

For our signup counts we note the day an owner first created an inbox and first got a code back. Only the
day is kept.

Self-hosters can change the 90 days with `OWNER_LINK_RETENTION_DAYS`. It is never shorter than the per-site
inbox window (`SITE_INBOX_WINDOW_DAYS`, 30 days by default), because that limit counts an owner's past
inboxes for each site.

## Client header

Clients identify themselves with `ShellMail-Client: <channel>/<version>`, where the channel is one of
`clawhub-skill`, `mcp`, `cli` or `sdk` (for example `ShellMail-Client: mcp/0.1.0`). Usage counters keep
only the channel (anything else counts as `other`), to count signups, first inboxes and first codes per
channel. `POST /v2/start` also stores the whole `<channel>/<version>` string, if it matches that strict
pattern, on the session and on the owner it creates (`origin_client`, kept with the owner), and shows it on
the approval page and in the sign-in email. Any other text is dropped. Requests without the header still work.

## Hosted usage counters

The hosted service counts its own usage (signups, inboxes, mail received, `wait_for_code` results, client
channels) in Workers Analytics Engine, using fixed categories only, never content. A self-hosted copy records
the same counters into your own Cloudflare account if the `METRICS` binding is present, and nothing if you
remove it.

## Per-site mail counts

To warn agents about sites that seem to refuse ShellMail addresses, the service counts, per site (registrable
domain) and UTC day, how many inboxes ended, how many of those got no mail from their site, and how many
owners they came from. Only the three numbers are kept, never which inbox, owner or address (not even hashed):
whether an owner was already counted for the site is read, when the inbox ends, from the inbox records the
service keeps anyway. Rows are deleted after 31 days. They are not
published; the only thing derived from them is the `warning` on `POST /v2/inboxes` (see [api.md](api.md)).

Site opt-outs (`POST /v2/optout`) keep the site's domain, when it opted out and how (its own file, or by hand).

When an operator blocks an owner after an abuse report, the block is recorded in an admin log apart from the
owner's audit log: when, the owner's id, the inbox the report named (if any), how many tokens and inboxes it
ended and a short ticket reference. It is kept as the record of the block, is not deleted by the owner's audit
retention, and is not shown in the owner's `GET /v2/audit`.

## Self-hosted telemetry (opt-in)

A self-hosted ShellMail sends nothing anywhere unless you turn telemetry on. To help the project learn how
ShellMail is used, set `TELEMETRY` to `on` (for example `"vars": { "TELEMETRY": "on" }` in `wrangler.jsonc`).
Once a week, on the Monday cron, your Worker then sends this to `https://shellmail.ai/v2/telemetry` (or to
`TELEMETRY_URL`, if you set it):

```json
{"schema": 1, "version": "2.0.0", "inbox_count_bucket": 10, "profile_counts_bucketed": {"sandbox": 10, "reader": 0, "full": 0}}
```

Counts are rounded up to 0, 1, 10, 100, 1,000, 10,000 or 100,000. Nothing else is sent: no addresses,
domains, ids, email content, or anything about your owners or agents.

The receiving end checks this exact shape and keeps only the counts and the version. To rate-limit, it keeps a
salted hash of your Worker's outgoing IP that changes daily, for 25 hours, and never the IP itself. Many
Workers share outgoing IPs, so the totals the project sees are directional, not exact. Remove the setting to
stop.
