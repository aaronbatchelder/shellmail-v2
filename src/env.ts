export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  DOMAIN: string;
  TRUSTED_AUTHSERV_ID: string;
  MAILER_MODE: "resend" | "memory";
  RESEND_API_KEY?: string;
  // Most inboxes one retention run purges (1-200, default 200).
  RETENTION_MAX_INBOXES?: string;
}
