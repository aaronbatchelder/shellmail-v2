// src/mailer.ts
import type { Env } from "./env";
import { ApiError } from "./lib/errors";
import { report } from "./sentry";

export interface OutgoingMail {
  to: string;
  // A From header; MAIL_FROM (or noreply@DOMAIN) when unset. Must be on a domain verified with the provider.
  from?: string;
  subject: string;
  text: string;
}

// Test-only sink, used when MAILER_MODE is "memory".
export const memoryOutbox: OutgoingMail[] = [];

export interface Mailer {
  send(mail: OutgoingMail): Promise<void>;
}

export function getMailer(env: Env): Mailer {
  if (env.MAILER_MODE === "memory") {
    return { async send(mail) { memoryOutbox.push(mail); } };
  }
  if (!env.RESEND_API_KEY) {
    console.error("mailer_misconfigured");
    report.message("mailer_misconfigured");
    throw new ApiError(503, "mailer_unavailable", "This server cannot send email right now.", "Ask whoever runs it to set RESEND_API_KEY.");
  }
  return {
    async send(mail) {
      const failed = new ApiError(502, "mail_send_failed", "Could not send the code email.", "Try again in a minute.");
      let res: Response;
      try {
        res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: mail.from || env.MAIL_FROM || `ShellMail <noreply@${env.DOMAIN}>`, to: [mail.to], subject: mail.subject, text: mail.text }),
        });
      } catch (err) {
        console.error("mail_send_failed", "network", String(err));
        report.message("mail_send_failed");
        throw failed;
      }
      if (!res.ok) {
        // Status only: the response body and our request can both carry the code or address.
        console.error("mail_send_failed", res.status);
        report.message("mail_send_failed");
        throw failed;
      }
    },
  };
}
