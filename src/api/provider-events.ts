// src/api/provider-events.ts
// POST /internal/resend/events: delivery events from Resend, signed the Svix way. Hard bounces and complaints
// mark the sent message, and a token with SUSPEND_AFTER of them within SUSPEND_WINDOW_MS stops sending.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { audit } from "../audit";
import { hmacSha256, safeEqual } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { nowIso } from "../lib/time";
import { track } from "../metrics";
import { SUSPEND_AFTER, SUSPEND_WINDOW_MS } from "../outbound";

const TOLERANCE_S = 5 * 60;

function b64decode(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
}
const b64encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

// Svix: signature = base64(HMAC-SHA256(base64-decoded secret after "whsec_", `${id}.${timestamp}.${body}`)),
// sent as space-separated "v1,<sig>" entries in svix-signature.
export async function verifySvix(secret: string, headers: { id?: string; timestamp?: string; signature?: string }, body: string, nowS = Date.now() / 1000): Promise<boolean> {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowS - Number(timestamp)) > TOLERANCE_S) return false;
  let key: Uint8Array;
  try {
    key = b64decode(secret.replace(/^whsec_/, ""));
  } catch {
    return false;
  }
  const expected = b64encode(await hmacSha256(key, `${id}.${timestamp}.${body}`));
  return signature.split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    return version === "v1" && sig !== undefined && safeEqual(sig, expected);
  });
}

const STATUS: Record<string, string> = { "email.bounced": "bounced", "email.complained": "complained" };
// pending, sent and failed < bounced_soft < bounced < complained.
const RANK_SQL = (v: string) => `CASE ${v} WHEN 'bounced_soft' THEN 1 WHEN 'bounced' THEN 2 WHEN 'complained' THEN 3 ELSE 0 END`;

// Resend's events are a few KB; anything much larger is not one, and is not read into memory.
export const MAX_EVENT_BYTES = 64 * 1024;

async function boundedText(c: Context<AppEnv>): Promise<string> {
  const declared = Number(c.req.header("Content-Length") ?? "0");
  const tooLarge = new ApiError(413, "too_large", "The event is too large.", "Nothing to do.");
  if (declared > MAX_EVENT_BYTES) throw tooLarge;
  const reader = c.req.raw.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_EVENT_BYTES) {
      await reader.cancel();
      throw tooLarge;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(chunks.length === 1 ? chunks[0] : new Uint8Array(chunks.flatMap((ch) => [...ch])));
}

// Only a permanent bounce counts toward suspension. Resend marks it bounce.type "Permanent"; "Transient" and
// "Undetermined" (and any other string) are recorded as bounced_soft and never suspend. An event with no
// bounce.type at all is treated as permanent: the stricter reading, since it may be a hard bounce.
const isHardBounce = (data: { bounce?: { type?: unknown } } | undefined) => {
  const type = data?.bounce?.type;
  return typeof type !== "string" || type.toLowerCase() === "permanent";
};

export async function resendEvents(c: Context<AppEnv>) {
  // Unconfigured: answer as if the path did not exist.
  if (!c.env.RESEND_WEBHOOK_SECRET) throw new ApiError(404, "not_found", "No such endpoint.", "See the ShellMail v2 API docs.");
  const body = await boundedText(c);
  const ok = await verifySvix(c.env.RESEND_WEBHOOK_SECRET, {
    id: c.req.header("svix-id"),
    timestamp: c.req.header("svix-timestamp"),
    signature: c.req.header("svix-signature"),
  }, body);
  if (!ok) throw new ApiError(401, "bad_signature", "The event signature did not verify.", "Check RESEND_WEBHOOK_SECRET.");
  let event: { type?: unknown; data?: { email_id?: unknown; bounce?: { type?: unknown } } };
  try {
    event = JSON.parse(body);
  } catch {
    throw new ApiError(400, "invalid_json", "The event is not JSON.", "Nothing to do.");
  }
  let status = typeof event.type === "string" ? STATUS[event.type] : undefined;
  if (status === "bounced" && !isHardBounce(event.data)) status = "bounced_soft";
  const providerId = typeof event.data?.email_id === "string" ? event.data.email_id : null;
  if (!status || !providerId) {
    track(c.env, "provider_event", { type: "ignored", suspended: false });
    return c.json({ ok: true, ignored: true });
  }

  // Statuses only move up (events can arrive late or out of order): a complaint or hard bounce is never
  // replaced by a soft bounce, so it keeps counting toward suspension.
  const sent = await c.env.DB
    .prepare(`UPDATE sent_messages SET status = ?1 WHERE provider_id = ?2 AND ${RANK_SQL("status")} < ${RANK_SQL("?1")} RETURNING token_id`)
    .bind(status, providerId)
    .first<{ token_id: string }>();
  if (!sent) {
    track(c.env, "provider_event", { type: "ignored", suspended: false });
    return c.json({ ok: true, ignored: true });
  }
  const since = new Date(Date.now() - SUSPEND_WINDOW_MS).toISOString();
  const suspended = await c.env.DB
    .prepare(
      "UPDATE tokens SET send_suspended_at = ?1, v2_changed_at = ?1 WHERE id = ?2 AND send_suspended_at IS NULL AND " +
        "(SELECT COUNT(*) FROM sent_messages WHERE token_id = ?2 AND status IN ('bounced', 'complained') AND created_at > ?3) >= ?4 RETURNING owner_id",
    )
    .bind(nowIso(), sent.token_id, since, SUSPEND_AFTER)
    .first<{ owner_id: string }>();
  if (suspended) await audit(c.env.DB, { ownerId: suspended.owner_id, tokenId: sent.token_id, action: "send.suspended", result: "ok" });
  track(c.env, "provider_event", { type: status as "bounced" | "bounced_soft" | "complained", suspended: Boolean(suspended) });
  console.log("provider_event", JSON.stringify({ status, suspended: Boolean(suspended) }));
  return c.json({ ok: true });
}
