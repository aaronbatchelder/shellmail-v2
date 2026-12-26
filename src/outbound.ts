// src/outbound.ts
// Minimal Outbound (spec section 6): sending for Full tokens only. A daily quota per token, a daily cap per
// owner and for the whole service, a per-minute burst limit, a kill switch, and suspension after repeated
// hard bounces or complaints.
// No imports: scripts/migrate-v1.mjs loads this file in Node too.
const HOUR = 3_600_000;

// v1's public plan limits (shellmail.ai/llms.txt): Free 10/day, Shell 50/day, Reef 100/day.
export const PLAN_QUOTAS: Record<string, number> = { free: 10, shell: 50, reef: 100 };
// For a new opt-in Full token, and the most an owner may set on one that has no v1 plan.
export const NEW_FULL_QUOTA = 10;
// v1's burst limit (llms.txt, "Anti-Spam").
export const SEND_BURST_PER_MINUTE = 5;
export const SUSPEND_AFTER = 3;
export const SUSPEND_WINDOW_MS = 7 * 24 * HOUR;
export const MAX_SEND_BYTES = 256 * 1024;
export const SENT_RETENTION_DAYS = 7;

// All of one owner's tokens together, and every token on the service, in any 24 hours. The service cap shares
// the mail provider's allowance with owner code mail (OWNER_MAIL_DAILY_CAP): set SEND_GLOBAL_DAILY_CAP to the
// provider plan's daily allowance minus that cap (docs/deploy.md).
export const DEFAULT_OWNER_SEND_DAILY_CAP = 200;
export const DEFAULT_GLOBAL_SEND_DAILY_CAP = 500;

type SendEnv = { SEND_DISABLED?: string; SEND_OWNER_DAILY_CAP?: string; SEND_GLOBAL_DAILY_CAP?: string; FULL_TOKEN_POLICY?: string };

const intVar = (raw: string | undefined, fallback: number) => {
  const n = raw?.trim() ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};

export const sendDisabled = (env: SendEnv) => env.SEND_DISABLED?.trim().toLowerCase() === "on";
export const ownerSendCap = (env: SendEnv) => intVar(env.SEND_OWNER_DAILY_CAP, DEFAULT_OWNER_SEND_DAILY_CAP);
export const globalSendCap = (env: SendEnv) => intVar(env.SEND_GLOBAL_DAILY_CAP, DEFAULT_GLOBAL_SEND_DAILY_CAP);

// Who may create a new Full token (sending is abuse-prone, so never anyone by default):
//   "operator" (default): only owners an operator has marked (owners.full_tokens_allowed = 1; migrated owners are);
//   "age:N": those, and owners whose account is at least N days old.
export function fullTokenMinAgeDays(env: SendEnv): number | null {
  const m = /^age:(\d{1,4})$/.exec(env.FULL_TOKEN_POLICY?.trim() ?? "");
  return m ? Number(m[1]) : null;
}

// The highest quota an owner may give a token: its v1 plan's, or the new-token default.
export const quotaCap = (v1Plan: string | null) => PLAN_QUOTAS[v1Plan ?? ""] ?? NEW_FULL_QUOTA;

export type SendLimit = "quota" | "owner_cap" | "global_cap";

// Inserts a pending sent_messages row only if the token, its owner and the service are all under their
// limits for the last 24 hours (failures not counted). One statement, so parallel sends cannot all slip
// under. On refusal, says which limit was hit.
export async function reserveSend(
  db: D1Database,
  row: { id: string; tokenId: string; ownerId: string; inboxId: string; to: string; subject: string; text: string | null; html: string | null; messageId: string; inReplyTo: string | null; replyToEmail: string | null; threadId: string; now: string },
  limits: { quota: number; ownerCap: number; globalCap: number },
): Promise<SendLimit | null> {
  const dayAgo = new Date(Date.parse(row.now) - 24 * HOUR).toISOString();
  // Every attempt counts, failed ones too: a provider call that timed out may still have sent the mail, and
  // a retry must not be able to send it twice past the quota.
  const counted = "created_at > ?14";
  const res = await db
    .prepare(
      "INSERT INTO sent_messages (id, token_id, owner_id, inbox_id, to_address, subject, body_text, body_html, message_id_header, in_reply_to, reply_to_email, thread_id, status, created_at) " +
        "SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'pending', ?13 " +
        `WHERE (SELECT COUNT(*) FROM sent_messages WHERE token_id = ?2 AND ${counted}) < ?15 ` +
        `AND (SELECT COUNT(*) FROM sent_messages WHERE owner_id = ?3 AND ${counted}) < ?16 ` +
        `AND (SELECT COUNT(*) FROM sent_messages WHERE ${counted}) < ?17`,
    )
    .bind(row.id, row.tokenId, row.ownerId, row.inboxId, row.to, row.subject, row.text, row.html, row.messageId, row.inReplyTo, row.replyToEmail, row.threadId, row.now, dayAgo, limits.quota, limits.ownerCap, limits.globalCap)
    .run();
  if (res.meta.changes === 1) return null;
  // Which one: read after the refusal, for the error message only.
  const n = await db
    .prepare(`SELECT (SELECT COUNT(*) FROM sent_messages WHERE token_id = ?1 AND ${counted.replace("?14", "?3")}) AS t, (SELECT COUNT(*) FROM sent_messages WHERE owner_id = ?2 AND ${counted.replace("?14", "?3")}) AS o`)
    .bind(row.tokenId, row.ownerId, dayAgo)
    .first<{ t: number; o: number }>();
  return n!.t >= limits.quota ? "quota" : n!.o >= limits.ownerCap ? "owner_cap" : "global_cap";
}

export async function sentToday(db: D1Database, tokenId: string): Promise<number> {
  const dayAgo = new Date(Date.now() - 24 * HOUR).toISOString();
  const row = await db.prepare("SELECT COUNT(*) AS n FROM sent_messages WHERE token_id = ? AND created_at > ?").bind(tokenId, dayAgo).first<{ n: number }>();
  return row!.n;
}
