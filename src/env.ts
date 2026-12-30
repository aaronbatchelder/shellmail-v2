export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  DOMAIN: string;
  // Optional sender for owner-code emails; defaults to noreply@DOMAIN. Must be a domain verified with the mail provider.
  MAIL_FROM?: string;
  // Optional comma list of more domains ShellMail addresses live on (one being retired, say), published at
  // GET /domains with DOMAIN and TRY_DOMAIN. Inboxes are still only created on DOMAIN.
  EXTRA_MAIL_DOMAINS?: string;
  // Optional domain of the abuse@ and security@ contacts on /abuse and /.well-known/security.txt (default DOMAIN).
  CONTACT_DOMAIN?: string;
  // Optional comma list of more domains (and their subdomains) refused as owner emails, besides DOMAIN.
  RESERVED_EMAIL_DOMAINS?: string;
  // Most owner code emails sent in any 24 hours, across all owners (default 80, for Resend Free's 100 a day).
  OWNER_MAIL_DAILY_CAP?: string;
  // Held-mail digest emails in any 24 hours (default 20), never more than a quarter of OWNER_MAIL_DAILY_CAP.
  HELD_DIGEST_DAILY_CAP?: string;
  // Most inboxes one owner may create for the same site (the registrable domain of `for`) in a rolling window of
  // SITE_INBOX_WINDOW_DAYS days, deleted and expired ones included; any_sender inboxes share one bucket of their
  // own. Defaults 2 and 30. Past it, 429 site_cap_reached.
  SITE_INBOX_CAP?: string;
  SITE_INBOX_WINDOW_DAYS?: string;
  // The warning POST /v2/inboxes adds when a site's recent inboxes ended without mail from it (src/site-signal.ts):
  // ended inboxes from at least SITE_NO_MAIL_MIN_INBOXES distinct owners (default 10), SITE_NO_MAIL_PERCENT of them with no mail from
  // the site (default 80), summed over SITE_NO_MAIL_WINDOW_DAYS UTC days, today included (default 7, at most 30).
  SITE_NO_MAIL_MIN_INBOXES?: string;
  SITE_NO_MAIL_PERCENT?: string;
  SITE_NO_MAIL_WINDOW_DAYS?: string;
  // Most live (not deleted, not expired) inboxes per owner (default 10, at most 500). Past it, 429 inbox_cap_reached.
  LIVE_INBOX_CAP?: string;
  TRUSTED_AUTHSERV_ID: string;
  // Optional separate registrable domain for demo inboxes (POST /v2/start). Unset: no demo inbox is issued.
  TRY_DOMAIN?: string;
  // Most sessions POST /v2/start issues in any hour, across all callers (default 200); past it, 503 start_busy.
  START_HOURLY_CAP?: string;
  // Most demo inboxes issued in any 24 hours (default 1000). Past it, /v2/start still issues a session.
  START_DEMO_DAILY_CAP?: string;
  // Sender of the demo code mail, and the only address a demo inbox accepts mail from (default demo@DOMAIN).
  DEMO_FROM?: string;
  // Turnstile on the /go approval pages and owner signup and recovery. Both are needed; see docs/deploy.md for running without them.
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  // Worker secret keying the IP and per-email rate-limit buckets (HMAC). Optional only for local dev: hosted must set it.
  RATE_KEY_SECRET?: string;
  MAILER_MODE: "resend" | "memory";
  RESEND_API_KEY?: string;
  // Minutes after an inbox is created, or after the agent's latest wait on it, during which arriving mail may
  // hand its code or link to the agent (1-1440, default 15). Later mail is reported as arrived_unrequested.
  CODE_GRACE_MINUTES?: string;
  // Days after an inbox ends (deleted or expired) that it stays linked to the owner who made it, for abuse
  // reports (default 90, 1-3650, never fewer than SITE_INBOX_WINDOW_DAYS). Then retention cuts the link; the
  // address is kept so it is never reused.
  OWNER_LINK_RETENTION_DAYS?: string;
  // Most inboxes one retention run purges (1-200, default 200).
  RETENTION_MAX_INBOXES?: string;
  // Workers Analytics Engine dataset for product counters (src/metrics.ts). Optional.
  METRICS?: AnalyticsEngineDataset;
  // Owner id of the canary account; its traffic is marked synthetic in metrics. Not a secret. Optional.
  CANARY_OWNER_ID?: string;
  // Error reports (src/sentry.ts). Off unless SENTRY_DSN is set.
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  // Opt-in weekly telemetry from a self-hosted deployment (src/telemetry.ts): "on" to enable.
  TELEMETRY?: string;
  TELEMETRY_URL?: string;
  // Hosted only: "on" to receive telemetry at POST /v2/telemetry (a 404 otherwise; src/api/telemetry.ts).
  TELEMETRY_RECEIVER?: string;
  // Hosted only: salt for hashing a telemetry sender's IP for rate limiting (src/api/telemetry.ts).
  // Without it there is no per-sender limit, only the global one.
  TELEMETRY_IP_SALT?: string;
}
