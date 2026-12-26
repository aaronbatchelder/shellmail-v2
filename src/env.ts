export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  DOMAIN: string;
  // Optional sender for owner-code emails; defaults to noreply@DOMAIN. Must be a domain verified with the mail provider.
  MAIL_FROM?: string;
  TRUSTED_AUTHSERV_ID: string;
  MAILER_MODE: "resend" | "memory";
  RESEND_API_KEY?: string;
  // Most inboxes one retention run purges (1-200, default 200).
  RETENTION_MAX_INBOXES?: string;
}
