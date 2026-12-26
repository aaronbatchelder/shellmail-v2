// src/mailer.ts
import type { Env } from "./env";
import { ApiError } from "./lib/errors";
import { report } from "./sentry";

export interface OutgoingMail {
  to: string;
  // A From header; MAIL_FROM (or noreply@DOMAIN) when unset. Must be on a domain verified with the provider.
  // Outbound sets the token's own address; Stage A's demo mail sets DEMO_FROM.
  from?: string;
  subject: string;
  text?: string;
  html?: string;
  headers?: Record<string, string>;
}

// Test-only sink, used when MAILER_MODE is "memory". Set `failNext` to make the next send fail.
export const memoryOutbox: (OutgoingMail & { text: string })[] = [];
export const memoryMailer = { failNext: false };

export interface Mailer {
  // Resolves with the provider's id for the message (null if it gave none).
  send(mail: OutgoingMail): Promise<{ providerId: string | null }>;
}

export function getMailer(env: Env): Mailer {
  if (env.MAILER_MODE === "memory") {
    return {
      async send(mail) {
        if (memoryMailer.failNext) {
          memoryMailer.failNext = false;
          throw new ApiError(502, "mail_send_failed", "Could not send the email.", "Try again in a minute.");
        }
        memoryOutbox.push({ ...mail, text: mail.text ?? "" });
        return { providerId: `mem_${memoryOutbox.length}` };
      },
    };
  }
  if (!env.RESEND_API_KEY) {
    console.error("mailer_misconfigured");
    report.message("mailer_misconfigured");
    throw new ApiError(503, "mailer_unavailable", "This server cannot send email right now.", "Ask whoever runs it to set RESEND_API_KEY.");
  }
  return {
    async send(mail) {
      const failed = new ApiError(502, "mail_send_failed", "Could not send the email.", "Try again in a minute.");
      let res: Response;
      try {
        res = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: mail.from || env.MAIL_FROM || `ShellMail <noreply@${env.DOMAIN}>`,
            to: [mail.to],
            subject: mail.subject,
            ...(mail.text !== undefined && { text: mail.text }),
            ...(mail.html !== undefined && { html: mail.html }),
            ...(mail.headers && { headers: mail.headers }),
          }),
        });
      } catch (err) {
        console.error("mail_send_failed", "network", err instanceof Error ? err.name : typeof err);
        report.message("mail_send_failed");
        throw failed;
      }
      if (!res.ok) {
        // Status only: the response body and our request can both carry the code, address or content.
        console.error("mail_send_failed", res.status);
        report.message("mail_send_failed");
        throw failed;
      }
      const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
      return { providerId: typeof body?.id === "string" ? body.id : null };
    },
  };
}
