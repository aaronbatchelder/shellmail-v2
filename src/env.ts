export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  DOMAIN: string;
  // Optional sender for owner-code emails; defaults to noreply@DOMAIN. Must be a domain verified with the mail provider.
  MAIL_FROM?: string;
  // Optional comma list of more domains (and their subdomains) refused as owner emails, besides DOMAIN.
  RESERVED_EMAIL_DOMAINS?: string;
  // Most owner code emails sent in any 24 hours, across all owners (default 80, for Resend Free's 100 a day).
  OWNER_MAIL_DAILY_CAP?: string;
  TRUSTED_AUTHSERV_ID: string;
  // Optional separate registrable domain for demo inboxes (POST /v2/start). Unset: no demo inbox is issued.
  TRY_DOMAIN?: string;
  // Most sessions POST /v2/start issues in any hour, across all callers (default 200); past it, 503 start_busy.
  START_HOURLY_CAP?: string;
  // Most demo inboxes issued in any 24 hours (default 1000). Past it, /v2/start still issues a session.
  START_DEMO_DAILY_CAP?: string;
  // Sender of the demo code mail, and the only address a demo inbox accepts mail from (default demo@DOMAIN).
  DEMO_FROM?: string;
  // Turnstile on the /go approval pages. Both are needed; see docs/deploy.md for running without them.
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  // Worker secret keying the IP and per-email rate-limit buckets (HMAC). Optional only for local dev: hosted must set it.
  RATE_KEY_SECRET?: string;
  MAILER_MODE: "resend" | "memory";
  RESEND_API_KEY?: string;
  // Signing secret (whsec_...) of the Resend webhook that reports bounces and complaints. Unset: the
  // endpoint answers 404 and no token is ever suspended automatically.
  RESEND_WEBHOOK_SECRET?: string;
  // Outbound (src/outbound.ts). "on" refuses every send (kill switch).
  SEND_DISABLED?: string;
  // "on": every write on /api/* and /v2/* answers 503 writes_frozen, reads still work. For a rollback to v1
  // (docs/cutover-runbook.md, R1): nothing changes in v2 while the export back is built and applied.
  WRITES_FROZEN?: string;
  // Most sends in any 24 hours by all of one owner's tokens (default 200), and by the whole service (default 500).
  SEND_OWNER_DAILY_CAP?: string;
  SEND_GLOBAL_DAILY_CAP?: string;
  // Who may create new Full tokens: "operator" (default; owners.full_tokens_allowed) or "age:N" (also owners N+ days old).
  FULL_TOKEN_POLICY?: string;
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
