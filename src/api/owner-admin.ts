// src/api/owner-admin.ts
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { INBOX_ID } from "./inboxes";
import { newId, newSecret, sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { readBody } from "../lib/http";
import { HOUR, checkRate } from "../lib/ratelimit";
import { isoIn, nowIso } from "../lib/time";
import { purgeInbox } from "../purge";
import { mergeSettings, readSettings } from "../settings";

function ownerId(c: Context<AppEnv>): string {
  const p = c.get("principal");
  if (p.kind !== "owner") throw new Error("guard should have required an owner key");
  return p.ownerId;
}

const TOKENS_PER_HOUR = 20;
const MAX_LIVE_TOKENS = 50;

export async function createToken(c: Context<AppEnv>) {
  const body = await readBody(c, false);
  const profile = body.profile ?? "sandbox";
  if (profile !== "sandbox") {
    throw new ApiError(400, "profile_unavailable", "Only the sandbox profile is available in this release.", "Create a sandbox token; Reader and Full arrive in later releases.");
  }
  const label = typeof body.label === "string" ? body.label.slice(0, 64) : null;
  const owner = ownerId(c);
  await checkRate(c.env.DB, `token:${owner}`, TOKENS_PER_HOUR, HOUR);
  const token = newSecret("sma");
  const id = newId("tok");
  // Count and insert in one statement, so parallel requests cannot pass the cap.
  const res = await c.env.DB
    .prepare(
      "INSERT INTO tokens (id, owner_id, token_hash, profile, label, created_at) SELECT ?1, ?2, ?3, 'sandbox', ?4, ?5 " +
        "WHERE (SELECT COUNT(*) FROM tokens WHERE owner_id = ?2 AND revoked_at IS NULL) < ?6",
    )
    .bind(id, owner, await sha256Hex(token), label, nowIso(), MAX_LIVE_TOKENS)
    .run();
  if (!res.meta.changes) {
    throw new ApiError(429, "too_many_tokens", `This owner already has ${MAX_LIVE_TOKENS} live agent tokens.`, "Revoke tokens you no longer use with DELETE /v2/tokens/{id}.");
  }
  c.set("auditTarget", id);
  return c.json({ id, token, profile: "sandbox", label, message: "Store this token now; it is not shown again." }, 201);
}

export async function listTokens(c: Context<AppEnv>) {
  const rows = await c.env.DB
    .prepare("SELECT id, label, profile, created_at, last_used_at, revoked_at FROM tokens WHERE owner_id = ? ORDER BY created_at")
    .bind(ownerId(c))
    .all();
  return c.json({ tokens: rows.results });
}

// How long a revoked token's `keep` inboxes go on living, so that none lives forever unused.
const ORPHANED_KEEP_MS = 7 * 24 * 3_600_000;

export async function revokeToken(c: Context<AppEnv>) {
  const id = c.req.param("id")!;
  const owner = ownerId(c);
  const expiresAt = isoIn(ORPHANED_KEEP_MS);
  // One batch, so the token is never revoked with its inboxes left to live forever.
  const [revoked, orphaned] = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL").bind(nowIso(), id, owner),
    // An inbox another live token can still use is left alone.
    c.env.DB
      .prepare(
        "UPDATE inboxes SET expires_at = ?1 WHERE owner_id = ?2 AND deleted_at IS NULL AND keep = 1 " +
          "AND (created_by_token = ?3 OR assigned_token = ?3) AND (expires_at IS NULL OR expires_at > ?1) " +
          "AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.id IN (inboxes.created_by_token, inboxes.assigned_token) AND t.revoked_at IS NULL)",
      )
      .bind(expiresAt, owner, id),
  ]);
  if (!revoked!.meta.changes) throw new ApiError(404, "not_found", "No active token with that id.", "List tokens with GET /v2/tokens.");
  const expiring = orphaned!.meta.changes;
  if (!expiring) return c.json({ revoked: true, kept_inboxes_expiring: 0 });
  c.set("auditDetail", { kept_inboxes_expiring: expiring, expires_at: expiresAt });
  return c.json({
    revoked: true,
    kept_inboxes_expiring: expiring,
    kept_inboxes_expire_at: expiresAt,
    message: `This token's ${expiring} persistent inbox(es) will expire in 7 days. Delete them sooner with DELETE /v2/owner/inboxes/{id}.`,
  });
}

const OWNER_INBOX_LIMIT = 500;
// Messages counted per inbox, so a list reads about a million index rows at most. A message_count of 2001
// means "2,000+", and message_count_capped is then true.
const MESSAGE_COUNT_CAP = 2001;
// Held emails listed per inbox, newest first; held_count counts them all.
const HELD_LISTED = 20;

interface OwnerInboxRow {
  inbox_id: string;
  address: string;
  created_at: string;
  expires_at: string | null;
  keep: number;
  created_by_token: string | null;
  assigned_token: string | null;
  message_count: number;
  held_count: number;
  held: string;
}

export async function listOwnerInboxes(c: Context<AppEnv>) {
  const rows = await c.env.DB
    .prepare(
      "SELECT id AS inbox_id, address, created_at, expires_at, keep, created_by_token, assigned_token, " +
        `(SELECT COUNT(*) FROM (SELECT 1 FROM messages m WHERE m.inbox_id = inboxes.id LIMIT ${MESSAGE_COUNT_CAP})) AS message_count, ` +
        // Mail held for the owner (src/inbound/holds.ts): the agent never got its codes or links. Verified only, so
        // mail held before ingest checked the sender rule cannot show a forged site here.
        "(SELECT COUNT(*) FROM messages m WHERE m.inbox_id = inboxes.id AND m.held_reason IS NOT NULL AND m.sender_verified = 1) AS held_count, " +
        "(SELECT json_group_array(json_object('email_id', h.id, 'received_at', h.received_at, 'sender_site', h.sender_site, 'reason', h.held_reason)) " +
        `FROM (SELECT id, received_at, sender_site, held_reason FROM messages m WHERE m.inbox_id = inboxes.id AND m.held_reason IS NOT NULL AND m.sender_verified = 1 ORDER BY m.rowid DESC LIMIT ${HELD_LISTED}) h) AS held ` +
        "FROM inboxes WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(ownerId(c), nowIso(), OWNER_INBOX_LIMIT)
    .all<OwnerInboxRow>();
  return c.json({
    inboxes: rows.results.map((r) => ({
      ...r,
      keep: r.keep === 1,
      message_count_capped: r.message_count >= MESSAGE_COUNT_CAP,
      held: JSON.parse(r.held) as { email_id: string; received_at: string; sender_site: string | null; reason: string }[],
    })),
  });
}

// Expired inboxes that are not yet purged can be deleted too.
export async function deleteOwnerInbox(c: Context<AppEnv>) {
  const id = c.req.param("id")!;
  const row = INBOX_ID.test(id)
    ? await c.env.DB.prepare("SELECT id FROM inboxes WHERE id = ? AND owner_id = ? AND deleted_at IS NULL").bind(id, ownerId(c)).first<{ id: string }>()
    : null;
  if (!row) throw new ApiError(404, "not_found", "No inbox with that id.", "List inboxes with GET /v2/owner/inboxes.");
  await purgeInbox(c.env, row.id);
  return c.json({ deleted: true });
}

// Each retry means another request wrote the settings in between, so this many failures in a row is not ordinary use.
const SETTINGS_ATTEMPTS = 10;

export async function updateSettings(c: Context<AppEnv>) {
  const body = await readBody(c);
  const id = ownerId(c);
  // Compare-and-swap: write only over the value that was merged into, so concurrent updates cannot undo each other.
  for (let attempt = 0; attempt < SETTINGS_ATTEMPTS; attempt++) {
    const row = await c.env.DB.prepare("SELECT settings_json FROM owners WHERE id = ?").bind(id).first<{ settings_json: string | null }>();
    if (!row) throw new ApiError(404, "not_found", "No such owner account.", "Sign up again with POST /v2/owners.");
    const current = row.settings_json;
    const next = mergeSettings(readSettings(current), body);
    const res = await c.env.DB.prepare("UPDATE owners SET settings_json = ?1 WHERE id = ?2 AND settings_json IS ?3").bind(JSON.stringify(next), id, current).run();
    if (!res.meta.changes) continue;
    c.set("auditDetail", { changed: Object.keys(body) });
    return c.json({ settings: next });
  }
  throw new ApiError(409, "settings_conflict", "The settings kept changing while this update was applied.", "Send the request again.");
}

export async function listAudit(c: Context<AppEnv>) {
  // Whole number only: SQLite rejects a fractional LIMIT.
  const limit = Math.min(500, Math.max(1, Math.trunc(Number(c.req.query("limit") ?? 100)) || 100));
  const rows = await c.env.DB
    .prepare("SELECT ts, token_id, action, target, result, detail_json FROM audit_log WHERE owner_id = ? ORDER BY id DESC LIMIT ?")
    .bind(ownerId(c), limit)
    .all();
  return c.json({ entries: rows.results });
}

const EMAIL_ID = /^em_[a-z2-7]{16}$/;

// The one place a whole message leaves the service, and only to the owner. Sent as a download that must
// not be sniffed: the content is sender-written and must never render in a browser.
// Only from a live inbox, as GET /v2/owner/inboxes lists them: mail in an expired inbox that the hourly
// retention run has not purged yet, or in a deleted one, is the same 404 as an unknown id.
export async function rawEmail(c: Context<AppEnv>) {
  const id = c.req.param("id")!;
  const row = EMAIL_ID.test(id)
    ? await c.env.DB
        .prepare(
          "SELECT m.r2_key, m.body_retained, m.held_reason, m.sender_verified FROM messages m JOIN inboxes i ON i.id = m.inbox_id " +
            "WHERE m.id = ? AND i.owner_id = ? AND i.deleted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > ?)",
        )
        .bind(id, ownerId(c), nowIso())
        .first<{ r2_key: string | null; body_retained: number; held_reason: string | null; sender_verified: number }>()
    : null;
  if (!row) throw new ApiError(404, "not_found", "No email with that id.", "Check the email_id.");
  const useExtracted = "Use the extracted code or links from wait_for_code or list_emails instead.";
  if (!row.body_retained || !row.r2_key) {
    throw new ApiError(410, "body_discarded", "This email's body was discarded after extraction, per your settings.", useExtracted);
  }
  const obj = await c.env.MAIL.get(row.r2_key);
  if (!obj) throw new ApiError(410, "body_discarded", "This email's body is no longer stored.", useExtracted);
  return new Response(obj.body, {
    headers: {
      "Content-Type": "message/rfc822",
      "Content-Disposition": `attachment; filename="${id}.eml"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      // Why the agent was not given this email's codes or links, when it was held for the owner.
      ...(row.held_reason && row.sender_verified === 1 && { "ShellMail-Held": row.held_reason }),
    },
  });
}
