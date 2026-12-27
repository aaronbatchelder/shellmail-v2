# Monitoring setup (manual, done by Aaron)

You do everything here yourself, in your own browser and Terminal. Claude never creates these accounts or
sees these secrets:
- Each `wrangler secret put` prompts for the value. Paste it there, never in a chat or a file.
- Shell variables holding secrets are read with `read -s`, so they stay out of your shell history.
- Do staging first; production waits for the v2 cutover.

## 1. Better Stack (uptime, heartbeat, status page)

- [ ] Create a Better Stack account (Uptime). Install its phone app and allow notifications.
- [ ] On-call: you, with push + email (add SMS if you want it).
- [ ] **Uptime monitor (staging):** type "Keyword", URL `<staging Worker URL>/health`, keyword `"ok":true`,
      check every 3 minutes from at least 2 regions, alert after 2 failed checks.
- [ ] **Heartbeat (staging canary):** name `shellmail-canary-staging`, period 60 minutes, grace 75 minutes.
      Copy its URL (`https://uptime.betterstack.com/api/v1/heartbeat/...`). It is a secret: anyone holding it
      can keep the alert quiet. It goes into the canary in section 5. The canary also calls `<URL>/fail`
      after two failed checks, which opens an incident at once.
- [ ] **Status page:** two components, "API" (the uptime monitor) and "Email delivery" (the heartbeat).
      Optional custom domain `status.shellmail.ai`: add the CNAME Better Stack shows to the shellmail.ai zone in
      Cloudflare, with the proxy off (grey cloud).
- [ ] Production (at cutover): an uptime monitor on `https://shellmail.ai/health`, and a heartbeat
      `shellmail-canary` with period 30 minutes and grace 35 minutes. If the canary cadence changes, keep grace
      at least period + 3 minutes. Add both to the status page.

## 2. Sentry (error reports)

- [ ] Create a Sentry account and a project named `shellmail-v2`, platform "Cloudflare Workers".
- [ ] Project settings → Security & Privacy: turn on "Data Scrubber", "Use Default Scrubbers" and
      "Prevent Storing of IP Addresses". The Worker already strips these; this is a second layer.
- [ ] Project settings → Client Keys (DSN) → Configure → Rate limit: 60 events per minute, so a crash loop
      can't use up the monthly quota.
- [ ] Alerts (see `docs/alerts.md`, rules 3, 4 and 8):
  - Issue alert: "A new issue is created" → email + push.
  - Error spike: if your plan offers metric alerts, "number of errors > 10 in 10 minutes", per environment.
    Otherwise, an issue alert "the issue is seen more than 10 times in 10 minutes". Either way → email + push.
  - Issue alert: message equals `mailer_misconfigured`, any occurrence → email + push.
  - Issue alert: message equals `mail_send_failed`, 3 or more events in 15 minutes → email + push.
  - Issue alert: message equals `retention_step_failed`, any occurrence → email + push (rule 8).
- [ ] Install the Sentry phone app and sign in.
- [ ] Copy the project's DSN, then in your Terminal, in `~/shellmail-v2`:
      ```bash
      npx wrangler secret put SENTRY_DSN --env staging
      ```
- [ ] After the staging deploy, compare inbound CPU time before and after Sentry (dashboard → Workers →
      shellmail-v2-staging → Observability, email invocations, CPU time p50 and p99). Inbound already uses
      8–23 ms against Workers Free's 10 ms. Don't recommend Workers Free to self-hosters with Sentry on
      until this is measured.

## 3. Cloudflare billing and usage notifications

- [ ] Dashboard → Manage Account → Billing: set a monthly budget you are comfortable with.
- [ ] Dashboard → Notifications → Add "Usage Based Billing", once per product used. Threshold: 80% of what
      your budget allows; deliver to your email. Notification names change from time to time, so pick the
      closest match. The products:
  - Workers: requests and CPU time.
  - D1: rows read, rows written, storage.
  - R2: Class A and Class B operations, storage.
  - Workers Analytics Engine: data points written, read queries.
- [ ] Analytics Engine: the dataset is created on its first write after deploy. Nothing to set up.

## 4. Resend for the canary (a separate account)

The canary sends from its own Resend account, so it never uses up the daily quota signup codes depend on.

- [ ] Create a second Resend account (for example with a `+canary` alias of your email).
- [ ] Domains → Add domain `canary.shellmail.ai`. Add the DNS records Resend shows (DKIM, SPF/MX for its
      return path) to the shellmail.ai zone in Cloudflare, and wait for "Verified". This doesn't touch
      shellmail.ai's own mail records.
- [ ] API Keys → Create: name `canary`, permission "Sending access", domain `canary.shellmail.ai`.
- [ ] Limits: the free plan allows 100 emails a day. The canary sends at most 48 a day on staging (hourly,
      plus retries) and at most 96 in production (every 30 minutes, plus retries). Go to every 10 minutes in
      production only on a paid plan.
- [ ] Suppression: Resend stops sending to an address that hard-bounced. If the canary fails at `wait` while
      Resend shows the email as sent, check this account's suppression list.

## 5. Staging canary (fixed mode)

This uses the staging Worker URL and the `v2test.shellmail.ai` mail domain. First, in your Terminal:

```bash
API=<staging Worker URL>
read -s CANARY_EMAIL && export CANARY_EMAIL   # a mailbox you control, used for nothing else
```

- [ ] **Canary owner:**
      ```bash
      curl -s -X POST "$API/v2/owners" -H 'Content-Type: application/json' -d "{\"email\":\"$CANARY_EMAIL\"}"
      read -s CODE                              # the 6-digit code from the email
      curl -s -X POST "$API/v2/owners/verify" -H 'Content-Type: application/json' \
        -d "{\"email\":\"$CANARY_EMAIL\",\"code\":\"$CODE\",\"intended_use\":\"codes\"}" | tee /dev/tty | pbcopy
      ```
      This prints the result once and copies it to the clipboard. Put it straight into your password manager,
      then run `read -s CANARY_TOKEN && export CANARY_TOKEN` and paste the `agent_token`. The `owner_key` stays
      in the password manager.
- [ ] **Keep inbox:**
      ```bash
      curl -s -X POST "$API/v2/inboxes" -H "Authorization: Bearer $CANARY_TOKEN" -H 'Content-Type: application/json' -d '{"keep":true,"for":"shellmail.ai"}'
      ```
      Note the `inbox_id` and `address`, and today's date (for rotation, below).
- [ ] **Exact routing rule:** Cloudflare dashboard → shellmail.ai → Email → Email Routing → Routing rules →
      Create address: the inbox's address on `v2test.shellmail.ai`, action "Send to a Worker", destination
      `shellmail-v2-staging`. Do not touch the catch-all, which belongs to v1.
- [ ] **Mark canary traffic as synthetic in metrics.** Find the canary owner's id and set it on the main
      Worker. The id is not secret; `secret put` just keeps it out of the repository.
      ```bash
      npx wrangler d1 execute shellmail-v2-staging --remote --env staging --command "SELECT id FROM owners WHERE email = '$CANARY_EMAIL'"
      npx wrangler secret put CANARY_OWNER_ID --env staging
      ```
- [ ] **Canary settings** (each prompts for the value):
      ```bash
      npx wrangler secret put CANARY_AGENT_TOKEN -c canary/wrangler.jsonc --env staging
      npx wrangler secret put RESEND_API_KEY -c canary/wrangler.jsonc --env staging     # the canary account's key
      npx wrangler secret put HEARTBEAT_URL -c canary/wrangler.jsonc --env staging
      npx wrangler secret put FIXED_INBOX_ID -c canary/wrangler.jsonc --env staging     # not secret; no commit needed to rotate
      ```
- [ ] **Canary API URL:** the staging Worker's URL is not in the repository (`canary/wrangler.jsonc` holds
      the placeholder `<STAGING_API_URL>`). Pass it when you deploy the canary, as below, with no trailing
      slash. Keep it in `$API` from the start of this section.
- [ ] **Deploy** (main Worker first):
      ```bash
      npx wrangler deploy --env staging
      npx wrangler deploy -c canary/wrangler.jsonc --env staging --var "API_BASE:$API"
      npx wrangler tail -c canary/wrangler.jsonc --env staging
      ```
      Within the hour the tail shows `canary {"ok":true,"mode":"fixed","stage":null,...}` and the Better Stack
      heartbeat turns "Up".

### Rotating the fixed inbox every 60 days (staging only)

The keep inbox stops accepting mail at 2,000 messages, and Phase 1 has no per-message delete. At 24 to 48
emails a day, that's 41 to 83 days. Rotate every 60 days and set a calendar reminder:

1. Create a new keep inbox (the `curl` above) and add its exact routing rule. Never reuse an old address:
   Resend suppresses addresses that bounced.
2. Run `npx wrangler secret put FIXED_INBOX_ID -c canary/wrangler.jsonc --env staging` with the new id. This
   redeploys the canary with the new value. If the canary then fails at `create` or `cursor`, redeploy it
   with the `--var "API_BASE:$API"` line above.
3. Wait for one passing run in `wrangler tail`.
4. Delete the old inbox with `curl -s -X DELETE "$API/v2/inboxes/<old inbox_id>" -H "Authorization: Bearer $CANARY_TOKEN"`,
   then delete its routing rule.

If you forget, the canary starts failing at `wait` once the inbox is full, and the heartbeat alert fires.
That's noisy but safe.

## 6. Production canary (fresh mode, at cutover)

Only once v2 receives all mail for shellmail.ai. Do the same owner setup as section 5 against
`https://shellmail.ai`, without the keep inbox or routing rule. Then:

```bash
npx wrangler secret put CANARY_OWNER_ID
npx wrangler secret put SENTRY_DSN
npx wrangler secret put TELEMETRY_IP_SALT          # a random value, e.g. from: openssl rand -hex 32
npx wrangler secret put TELEMETRY_RECEIVER         # the value: on (without it POST /v2/telemetry is a 404)
npx wrangler secret put CANARY_AGENT_TOKEN -c canary/wrangler.jsonc
npx wrangler secret put RESEND_API_KEY -c canary/wrangler.jsonc
npx wrangler secret put HEARTBEAT_URL -c canary/wrangler.jsonc
npx wrangler deploy -c canary/wrangler.jsonc
```

Then remove the staging canary: `npx wrangler delete -c canary/wrangler.jsonc --env staging`.

## 7. Where every setting lives

| Setting | Secret? | Worker | Command (in your Terminal, in ~/shellmail-v2) |
|---|---|---|---|
| `SENTRY_DSN` | low | main | `npx wrangler secret put SENTRY_DSN --env staging` |
| `TELEMETRY_IP_SALT` | yes | main (hosted only; without it there is no per-sender limit) | `npx wrangler secret put TELEMETRY_IP_SALT --env staging` |
| `TELEMETRY_RECEIVER` | no (`on`) | main (hosted only) | `npx wrangler secret put TELEMETRY_RECEIVER --env staging` |
| `CANARY_OWNER_ID` | no (an id) | main | `npx wrangler secret put CANARY_OWNER_ID --env staging` |
| `RESEND_API_KEY` (signup account, exists already) | yes | main | unchanged |
| `CANARY_AGENT_TOKEN` | yes | canary | `npx wrangler secret put CANARY_AGENT_TOKEN -c canary/wrangler.jsonc --env staging` |
| `RESEND_API_KEY` (canary account, sending only) | yes | canary | `npx wrangler secret put RESEND_API_KEY -c canary/wrangler.jsonc --env staging` |
| `HEARTBEAT_URL` | yes | canary | `npx wrangler secret put HEARTBEAT_URL -c canary/wrangler.jsonc --env staging` |
| `FIXED_INBOX_ID` | no (an id) | canary (staging only) | `npx wrangler secret put FIXED_INBOX_ID -c canary/wrangler.jsonc --env staging` |
| `CF_ACCOUNT_ID`, `CF_API_TOKEN` | token: yes | none: your shell only, for the readout | see section 8 |

For production, drop `--env staging`. Ids can be `vars` in the wrangler file instead, if you prefer them committed.

## 8. Weekly readout

- [ ] Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom: permission
      "Account · Account Analytics · Read", your account only. Store it in your password manager.
- [ ] Each Monday, in your Terminal:
      ```bash
      export CF_ACCOUNT_ID=<your account id>
      read -s CF_API_TOKEN && export CF_API_TOKEN
      node scripts/metrics-summary.mjs --env staging
      ```
      The profile line needs `wrangler login`.
