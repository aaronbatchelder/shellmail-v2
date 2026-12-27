// src/api/owner-admin.ts
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { newId, newSecret, sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { readBody } from "../lib/http";
import { nowIso } from "../lib/time";
import { mergeSettings, readSettings } from "../settings";

function ownerId(c: Context<AppEnv>): string {
  const p = c.get("principal");
  if (p.kind !== "owner") throw new Error("guard should have required an owner key");
  return p.ownerId;
}

export async function createToken(c: Context<AppEnv>) {
  const body = await readBody(c, false);
  const profile = body.profile ?? "sandbox";
  if (profile !== "sandbox") {
    throw new ApiError(400, "profile_unavailable", "Only the sandbox profile is available in this release.", "Create a sandbox token; Reader and Full arrive in later releases.");
  }
  const label = typeof body.label === "string" ? body.label.slice(0, 64) : null;
  const token = newSecret("sma");
  const id = newId("tok");
  await c.env.DB
    .prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, label, created_at) VALUES (?, ?, ?, 'sandbox', ?, ?)")
    .bind(id, ownerId(c), await sha256Hex(token), label, nowIso())
    .run();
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

export async function revokeToken(c: Context<AppEnv>) {
  const res = await c.env.DB
    .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL")
    .bind(nowIso(), c.req.param("id"), ownerId(c))
    .run();
  if (!res.meta.changes) throw new ApiError(404, "not_found", "No active token with that id.", "List tokens with GET /v2/tokens.");
  return c.json({ revoked: true });
}

export async function updateSettings(c: Context<AppEnv>) {
  const body = await readBody(c);
  const id = ownerId(c);
  const row = await c.env.DB.prepare("SELECT settings_json FROM owners WHERE id = ?").bind(id).first<{ settings_json: string | null }>();
  const next = mergeSettings(readSettings(row?.settings_json), body);
  await c.env.DB.prepare("UPDATE owners SET settings_json = ? WHERE id = ?").bind(JSON.stringify(next), id).run();
  c.set("auditDetail", { changed: Object.keys(body) });
  return c.json({ settings: next });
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
export async function rawEmail(c: Context<AppEnv>) {
  const id = c.req.param("id")!;
  const row = EMAIL_ID.test(id)
    ? await c.env.DB
        .prepare("SELECT m.r2_key, m.body_retained FROM messages m JOIN inboxes i ON i.id = m.inbox_id WHERE m.id = ? AND i.owner_id = ? AND i.deleted_at IS NULL")
        .bind(id, ownerId(c))
        .first<{ r2_key: string | null; body_retained: number }>()
    : null;
  if (!row) throw new ApiError(404, "not_found", "No email with that id.", "Check the email_id.");
  if (!row.body_retained || !row.r2_key) {
    throw new ApiError(410, "body_discarded", "This email's body was discarded after extraction, per your settings.", "Turn off discard_bodies to keep future bodies.");
  }
  const obj = await c.env.MAIL.get(row.r2_key);
  if (!obj) throw new ApiError(410, "body_discarded", "This email's body is no longer stored.", "Bodies are deleted when the inbox expires.");
  return new Response(obj.body, {
    headers: {
      "Content-Type": "message/rfc822",
      "Content-Disposition": `attachment; filename="${id}.eml"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
