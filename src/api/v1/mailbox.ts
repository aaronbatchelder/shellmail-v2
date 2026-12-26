// src/api/v1/mailbox.ts
// The v1 adapter's view of a token: one persistent address (its "mailbox"), and the Full view of its mail.
// Full is v1's raw behavior: bodies, subjects and senders of all mail, verified or not. What v2 adds
// (sender_verified, flags) rides along as extra fields; codes and links come from v2's extraction, so text
// hidden from a human reader is never offered as an otp_code.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { agentOf } from "../inboxes";
import { ApiError } from "../../lib/errors";
import { nowIso } from "../../lib/time";
import { parseEmail } from "../../inbound/parse";

export interface Mailbox {
  inboxId: string;
  address: string;
  origin: string;
  ownerId: string;
  tokenId: string;
  // Days mail is kept (7 for addresses migrated from v1), or null: shown as each email's expires_at.
  ttlDays: number | null;
}

export async function mailboxOf(c: Context<AppEnv>): Promise<Mailbox> {
  const p = agentOf(c);
  const row = await c.env.DB
    .prepare(
      "SELECT id, address, origin, message_ttl_days FROM inboxes WHERE assigned_token = ? AND owner_id = ? AND keep = 1 AND deleted_at IS NULL " +
        "AND (expires_at IS NULL OR expires_at > ?)",
    )
    .bind(p.tokenId, p.ownerId, nowIso())
    .first<{ id: string; address: string; origin: string; message_ttl_days: number | null }>();
  if (!row) {
    throw new ApiError(409, "no_v1_address", "This token has no ShellMail address.", "Ask your owner for a Full token with an address (POST /v2/tokens with profile full).");
  }
  return { inboxId: row.id, address: row.address, origin: row.origin, ownerId: p.ownerId, tokenId: p.tokenId, ttlDays: row.message_ttl_days };
}

export const EMAIL_ID = /^em_[a-z2-7]{16}$/;

// Columns for the summary of a message. Binds nothing; m is messages.
export const SUMMARY_COLUMNS =
  "m.id, m.received_at, m.from_address, m.from_name, m.subject, m.thread_id, m.read_at, m.archived_at, m.sender_verified, m.flags_json, " +
  "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_code, " +
  "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'link' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_link";

export interface SummaryRow {
  id: string;
  received_at: string;
  from_address: string | null;
  from_name: string | null;
  subject: string | null;
  thread_id: string | null;
  read_at: string | null;
  archived_at: string | null;
  sender_verified: number;
  flags_json: string;
  otp_code: string | null;
  otp_link: string | null;
}

// When retention deletes the message (v1's EmailSummary.expires_at), or null when it is kept for the inbox's life.
export const expiresAt = (receivedAt: string, ttlDays: number | null) =>
  ttlDays === null ? null : new Date(Date.parse(receivedAt) + ttlDays * 86_400_000).toISOString();

// v1's EmailSummary (openapi.json), plus is_archived, thread_id and v2's sender_verified and flags.
export function v1Summary(m: SummaryRow, ttlDays: number | null) {
  return {
    id: m.id,
    from_addr: m.from_address,
    from_name: m.from_name,
    // A Subject the sender's signature did not cover is not stored (null): v1 clients get "", never the raw one.
    subject: m.subject ?? "",
    received_at: m.received_at,
    is_read: m.read_at !== null,
    is_archived: m.archived_at !== null,
    otp_code: m.otp_code,
    otp_link: m.otp_link,
    expires_at: expiresAt(m.received_at, ttlDays),
    thread_id: m.thread_id,
    sender_verified: m.sender_verified === 1,
    flags: JSON.parse(m.flags_json) as string[],
  };
}

const notFound = () => new ApiError(404, "not_found", "No email with that id in this mailbox.", "List emails with GET /api/mail.");

export async function loadSummary(c: Context<AppEnv>, box: Mailbox, id: string): Promise<SummaryRow & { r2_key: string | null; body_retained: number; message_id_header: string | null; in_reply_to: string | null; references_header: string | null }> {
  const row = EMAIL_ID.test(id)
    ? await c.env.DB
        .prepare(`SELECT ${SUMMARY_COLUMNS}, m.r2_key, m.body_retained, m.message_id_header, m.in_reply_to, m.references_header FROM messages m WHERE m.id = ? AND m.inbox_id = ?`)
        .bind(id, box.inboxId)
        .first<SummaryRow & { r2_key: string | null; body_retained: number; message_id_header: string | null; in_reply_to: string | null; references_header: string | null }>()
    : null;
  if (!row) throw notFound();
  return row;
}

export interface Body {
  text: string | null;
  html: string | null;
}

// The message as its sender wrote it: from R2 for mail v2 received, from v1_bodies for mail copied from v1.
// null when the owner discards bodies or the object is gone.
// o.v1Copy false: the caller has already looked in v1_bodies.
export async function loadBody(c: Context<AppEnv>, m: { id: string; r2_key: string | null; body_retained: number }, o: { v1Copy?: boolean } = {}): Promise<Body | null> {
  if (o.v1Copy !== false) {
    const copied = await c.env.DB.prepare("SELECT body_text, body_html FROM v1_bodies WHERE message_id = ?").bind(m.id).first<{ body_text: string | null; body_html: string | null }>();
    if (copied) return { text: copied.body_text, html: copied.body_html };
  }
  if (!m.body_retained || !m.r2_key) return null;
  const obj = await c.env.MAIL.get(m.r2_key);
  if (!obj) return null;
  try {
    const parsed = await parseEmail(await obj.arrayBuffer());
    // Not the raw Subject: when v2 withheld it (unsigned), it stays withheld.
    return { text: parsed.text, html: parsed.html };
  } catch (error) {
    console.warn("v1_body_parse_failed", JSON.stringify({ message_id: m.id, error: error instanceof Error ? error.name : typeof error }));
    return null;
  }
}

export function intParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw === undefined || raw.trim() === "" ? fallback : Math.trunc(Number(raw));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
