// src/webhooks.ts
// v1-format webhooks: one per Full token, for its own address (spec section 5). Owner webhooks and
// profile-filtered deliveries are phase 4. Logs carry ids and status codes only.
import type { Env } from "./env";
import { hmacSha256, toHex } from "./lib/crypto";
import { track } from "./metrics";
export { webhookUrlProblem } from "./lib/webhook-url";

export const WEBHOOK_TIMEOUT_MS = 10_000;

type Kind = "slack" | "discord" | "json";
export function kindOf(url: string): Kind {
  const u = new URL(url);
  if (u.hostname === "hooks.slack.com") return "slack";
  if ((u.hostname === "discord.com" || u.hostname === "discordapp.com") && u.pathname.startsWith("/api/webhooks/")) return "discord";
  return "json";
}

interface Delivered {
  address: string;
  id: string;
  from_addr: string | null;
  from_name: string | null;
  subject: string | null;
  received_at: string;
  otp_code: string | null;
  otp_link: string | null;
}

export function payloadFor(kind: Kind, m: Delivered): unknown {
  const email = { id: m.id, from_addr: m.from_addr, from_name: m.from_name, subject: m.subject, received_at: m.received_at, otp_code: m.otp_code, otp_link: m.otp_link };
  if (kind === "json") return { event: "email.received", address: m.address, email };
  const line = `New email to ${m.address} from ${m.from_name || m.from_addr || "unknown sender"}: ${m.subject ?? "(no subject)"}` + (m.otp_code ? ` (code ${m.otp_code})` : "");
  return kind === "slack" ? { text: line } : { content: line };
}

// Fires the v1 webhook of the Full token that holds this inbox, if it has one. Never throws.
export async function fireV1Webhook(env: Env, inboxId: string, messageId: string): Promise<void> {
  try {
    const row = await env.DB
      .prepare(
        "SELECT w.url, w.secret, i.address, m.id, m.from_address AS from_addr, m.from_name, m.subject, m.received_at, " +
          "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_code, " +
          "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'link' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_link " +
          "FROM inboxes i JOIN tokens t ON t.id = i.assigned_token JOIN webhooks w ON w.token_id = t.id AND w.format = 'v1' JOIN messages m ON m.inbox_id = i.id " +
          // Deny by default: only a live Full token's own persistent address.
          "WHERE i.id = ? AND m.id = ? AND i.keep = 1 AND i.deleted_at IS NULL AND t.revoked_at IS NULL AND t.profile = 'full'",
      )
      .bind(inboxId, messageId)
      .first<Delivered & { url: string; secret: string }>();
    if (!row) return;
    const kind = kindOf(row.url);
    const body = JSON.stringify(payloadFor(kind, row));
    const signature = toHex(await hmacSha256(new TextEncoder().encode(row.secret), body));
    let res: Response;
    try {
      res = await fetch(row.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-ShellMail-Signature": signature, "User-Agent": "ShellMail-Webhook/2" },
        body,
        // A redirect is not followed: the URL was checked, wherever it redirects to was not.
        redirect: "manual",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
    } catch (error) {
      track(env, "v1_webhook", { kind, result: "network_error" });
      throw error;
    }
    const result = res.status >= 300 && res.status < 400 ? "redirect" : res.ok ? "delivered" : "http_error";
    track(env, "v1_webhook", { kind, result });
    console.log("webhook_delivered", JSON.stringify({ message_id: messageId, status: res.status }));
  } catch (error) {
    console.warn("webhook_failed", JSON.stringify({ message_id: messageId, error: error instanceof Error ? error.name : typeof error }));
  }
}
