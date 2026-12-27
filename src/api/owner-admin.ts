// src/api/owner-admin.ts
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { INBOX_ID, MAX_ACTIVE_INBOXES_PER_OWNER } from "./inboxes";
import { newId, newSecret, randomString, sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { readBody } from "../lib/http";
import { HOUR, checkRate } from "../lib/ratelimit";
import { isoIn, nowIso } from "../lib/time";
import { purgeInbox } from "../purge";
import { NEW_FULL_QUOTA, fullTokenMinAgeDays, quotaCap } from "../outbound";
import { mergeSettings, readSettings } from "../settings";
import { demoSender, ownerSender } from "../start";
import type { Env } from "../env";

function ownerId(c: Context<AppEnv>): string {
  const p = c.get("principal");
  if (p.kind !== "owner") throw new Error("guard should have required an owner key");
  return p.ownerId;
}

const TOKENS_PER_HOUR = 20;
const MAX_LIVE_TOKENS = 50;

// Local parts an owner may choose: lower-case letters, digits, dot, hyphen and underscore, no '+', not
// reserved here, and never a name v1 handed out (v1_reserved_names).
const LOCAL_PART = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
// Role and service names (RFC 2142 and common practice), and names that would pass for ShellMail itself.
export const RESERVED_LOCAL_PARTS = new Set([
  "abuse", "account", "accounts", "admin", "administrator", "alerts", "api", "auth", "billing", "bounce", "bounces",
  "careers", "compliance", "contact", "daemon", "demo", "dmarc", "dkim", "email", "ftp", "help", "hostmaster", "hr", "imap",
  "info", "invoice", "invoices", "jobs", "legal", "login", "mail", "mailer-daemon", "marketing", "news", "newsletter",
  "no-reply", "nobody", "noc", "noreply", "notifications", "notify", "null", "oauth", "official", "ops", "owner",
  "owners", "payment", "payments", "pop", "postmaster", "press", "privacy", "root", "sales", "security", "shellmail",
  "signin", "smtp", "spf", "staff", "status", "support", "system", "team", "usenet", "uucp", "verify",
  "verification", "webmaster", "www",
]);

// The addresses this server sends from (DEMO_FROM, MAIL_FROM) are reserved too, read per request so a
// changed setting takes effect at once. Their local parts are reserved whatever domain they are on.
function senderLocalParts(env: Env): Set<string> {
  return new Set([demoSender(env), ownerSender(env)].map((a) => a.slice(0, a.lastIndexOf("@"))));
}

function localPartOf(value: unknown, env: Env): string | null {
  if (value === undefined || value === null || value === "auto") return null;
  const local = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!LOCAL_PART.test(local) || local.includes("..") || RESERVED_LOCAL_PARTS.has(local) || senderLocalParts(env).has(local)) {
    throw new ApiError(400, "invalid_address", "`address` must be a name like my-agent (letters, digits, . - _), or \"auto\".", "Pick another name, or send \"auto\" for a random one.", { field: "address" });
  }
  return local;
}

function quotaOf(value: unknown, cap: number): number {
  if (value === undefined) return Math.min(NEW_FULL_QUOTA, cap);
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > cap) {
    throw new ApiError(400, "invalid_quota", `send_quota_daily must be a whole number from 0 to ${cap}.`, `Send a value up to ${cap}.`, { field: "send_quota_daily", max: cap });
  }
  return value;
}

const tooManyTokens = () =>
  new ApiError(429, "too_many_tokens", `This owner already has ${MAX_LIVE_TOKENS} live agent tokens.`, "Revoke tokens you no longer use with DELETE /v2/tokens/{id}.");

// Sending is abuse-prone, so new Full tokens are for owners an operator opted in (migrated v1 owners are),
// or, under FULL_TOKEN_POLICY "age:N", owners at least N days old.
async function mayCreateFull(c: Context<AppEnv>, owner: string): Promise<boolean> {
  const row = await c.env.DB.prepare("SELECT full_tokens_allowed, created_at FROM owners WHERE id = ?").bind(owner).first<{ full_tokens_allowed: number; created_at: string }>();
  if (!row) return false;
  if (row.full_tokens_allowed === 1) return true;
  const days = fullTokenMinAgeDays(c.env);
  return days !== null && Date.now() - Date.parse(row.created_at) >= days * 86_400_000;
}

export async function createToken(c: Context<AppEnv>) {
  const body = await readBody(c, false);
  const profile = body.profile ?? "sandbox";
  if (profile !== "sandbox" && profile !== "full") {
    throw new ApiError(400, "profile_unavailable", "Only the sandbox and full profiles are available in this release.", "Create a sandbox token, or a full token with an address; Reader arrives in a later release.");
  }
  const label = typeof body.label === "string" ? body.label.slice(0, 64) : null;
  const owner = ownerId(c);
  // Checked before anything is spent: a refused Full request uses no hourly allowance.
  const local = profile === "full" ? localPartOf(body.address, c.env) : null;
  const quota = profile === "full" ? quotaOf(body.send_quota_daily, NEW_FULL_QUOTA) : null;
  if (profile === "full" && !(await mayCreateFull(c, owner))) {
    throw new ApiError(403, "full_not_enabled", "Full tokens (reading and sending) are not enabled for this account yet.", "Use a sandbox token, or ask the operator of this ShellMail server to enable Full tokens.");
  }
  await checkRate(c.env.DB, `token:${owner}`, TOKENS_PER_HOUR, HOUR);
  const token = newSecret("sma");
  const id = newId("tok");
  const now = nowIso();
  const tokenHash = await sha256Hex(token);
  // Count and insert in one statement, so parallel requests cannot pass the cap.
  const INSERT_TOKEN =
    "INSERT INTO tokens (id, owner_id, token_hash, profile, send_quota_daily, label, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 " +
    "WHERE (SELECT COUNT(*) FROM tokens WHERE owner_id = ?2 AND revoked_at IS NULL) < ?8";
  if (profile === "sandbox") {
    const made = await c.env.DB.prepare(INSERT_TOKEN).bind(id, owner, tokenHash, profile, quota, label, now, MAX_LIVE_TOKENS).run();
    if (!made.meta.changes) throw tooManyTokens();
    c.set("auditTarget", id);
    return c.json({ id, token, profile, label, message: "Store this token now; it is not shown again." }, 201);
  }
  // Full: the token gets a persistent address of its own, which the v1 paths act on. Every condition the
  // inbox needs is on the token's insert too, so a refusal writes neither row: nothing to clean up after.
  const inboxId = newId("ibx");
  for (let attempt = 0; attempt < 4; attempt++) {
    const name = local ?? randomString(10);
    const address = `${name}@${c.env.DOMAIN}`;
    try {
      const [made] = await c.env.DB.batch([
        c.env.DB
          .prepare(
            `${INSERT_TOKEN} AND NOT EXISTS (SELECT 1 FROM v1_reserved_names WHERE local = ?9) ` +
              "AND (SELECT COUNT(*) FROM inboxes WHERE owner_id = ?2 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?7)) < ?10",
          )
          .bind(id, owner, tokenHash, profile, quota, label, now, MAX_LIVE_TOKENS, name, MAX_ACTIVE_INBOXES_PER_OWNER),
        c.env.DB
          .prepare(
            "INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, expires_at, created_at) " +
              "SELECT ?1, ?2, ?3, ?4, 1, NULL, ?5 WHERE EXISTS (SELECT 1 FROM tokens WHERE id = ?3)",
          )
          .bind(inboxId, owner, id, address, now),
      ]);
      if (!made!.meta.changes) {
        // Which condition it was: the token cap first, then the name, then the inbox cap.
        const why = (await c.env.DB
          .prepare(
            "SELECT (SELECT COUNT(*) FROM tokens WHERE owner_id = ?1 AND revoked_at IS NULL) >= ?2 AS tokens_full, " +
              "EXISTS (SELECT 1 FROM v1_reserved_names WHERE local = ?3) AS held",
          )
          .bind(owner, MAX_LIVE_TOKENS, name)
          .first<{ tokens_full: number; held: number }>())!;
        if (why.tokens_full) throw tooManyTokens();
        if (why.held && local) throw new ApiError(409, "address_taken", "That address is taken.", "Pick another name, or send \"auto\".");
        if (why.held) continue;
        throw new ApiError(429, "too_many_inboxes", `This owner already has ${MAX_ACTIVE_INBOXES_PER_OWNER} active inboxes.`, "Delete inboxes you no longer need, or wait for them to expire.");
      }
      c.set("auditTarget", id);
      c.set("auditDetail", { inbox_id: inboxId });
      return c.json({ id, token, profile, label, address, inbox_id: inboxId, send_quota_daily: quota, message: "Store this token now; it is not shown again." }, 201);
    } catch (error) {
      // The batch is one transaction: on a taken address neither row was written.
      if (!(error instanceof Error && error.message.includes("UNIQUE constraint failed: inboxes.address"))) throw error;
      if (local) throw new ApiError(409, "address_taken", "That address is taken.", "Pick another name, or send \"auto\".");
    }
  }
  throw new ApiError(503, "address_unavailable", "Could not allocate an address.", "Try again.");
}

// Changes a token's label, profile or send quota. Raising a token to Full needs a persistent address it already
// holds (a migrated token the owner had lowered); a quota can go up to the token's ceiling (quotaCap).
export async function updateToken(c: Context<AppEnv>) {
  const id = c.req.param("id")!;
  const owner = ownerId(c);
  const body = await readBody(c);
  const t = await c.env.DB
    .prepare(
      "SELECT t.profile, t.v1_plan, t.probation_until > ?3 AS on_probation, (SELECT COUNT(*) FROM inboxes i WHERE i.assigned_token = t.id AND i.keep = 1 AND i.deleted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > ?3)) AS addresses " +
        "FROM tokens t WHERE t.id = ?1 AND t.owner_id = ?2 AND t.revoked_at IS NULL",
    )
    .bind(id, owner, nowIso())
    .first<{ profile: string; v1_plan: string | null; on_probation: number | null; addresses: number }>();
  if (!t) throw new ApiError(404, "not_found", "No active token with that id.", "List tokens with GET /v2/tokens.");
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const key of Object.keys(body)) {
    if (key === "label") {
      if (typeof body.label !== "string") throw new ApiError(400, "invalid_label", "label must be a string.", "Send a short label.");
      sets.push("label = ?");
      binds.push(body.label.slice(0, 64));
    } else if (key === "profile") {
      if (body.profile !== "sandbox" && body.profile !== "full") {
        throw new ApiError(400, "profile_unavailable", "Only the sandbox and full profiles are available in this release.", "Send profile sandbox or full.");
      }
      // An agent added through a sign-in link (Stage A, src/api/go.ts) is not trusted with sending until the
      // owner confirms it from the notice.
      if (body.profile === "full" && t.on_probation === 1) {
        throw new ApiError(409, "on_probation", "This token is on probation until you confirm it from the notice we mailed you.", "Confirm the agent from the notice email, or wait until its probation ends.");
      }
      if (body.profile === "full" && t.addresses === 0) {
        throw new ApiError(409, "needs_address", "A full token needs a persistent address, and this token has none.", "Create a new token with POST /v2/tokens {\"profile\": \"full\"}.");
      }
      // Raising to Full is creating a Full token as far as the opt-in goes: it is re-checked every time.
      if (body.profile === "full" && !(await mayCreateFull(c, owner))) {
        throw new ApiError(403, "full_not_enabled", "Full tokens (reading and sending) are not enabled for this account yet.", "Keep this token on Sandbox, or ask the operator of this ShellMail server to enable Full tokens.");
      }
      sets.push("profile = ?");
      binds.push(body.profile);
    } else if (key === "send_quota_daily") {
      sets.push("send_quota_daily = ?");
      binds.push(quotaOf(body.send_quota_daily, quotaCap(t.v1_plan)));
    } else {
      throw new ApiError(400, "invalid_field", `${key}: unknown field`, "Send label, profile or send_quota_daily.", { field: key });
    }
  }
  if (!sets.length) throw new ApiError(400, "nothing_to_update", "Send label, profile or send_quota_daily.", "Send at least one field.");
  // v2_changed_at: the migration's delta run must not undo an owner's change.
  // revoked_at IS NULL again here: a token revoked since the SELECT above stays as it was.
  const res = await c.env.DB.prepare(`UPDATE tokens SET ${sets.join(", ")}, v2_changed_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL`).bind(...binds, nowIso(), id, owner).run();
  if (!res.meta.changes) throw new ApiError(404, "not_found", "No active token with that id.", "List tokens with GET /v2/tokens.");
  c.set("auditDetail", { changed: Object.keys(body) });
  const row = await c.env.DB.prepare("SELECT id, label, profile, send_quota_daily FROM tokens WHERE id = ?").bind(id).first();
  return c.json({ token: row });
}

export async function listTokens(c: Context<AppEnv>) {
  const rows = await c.env.DB
    .prepare("SELECT id, label, profile, send_quota_daily, send_suspended_at, created_at, last_used_at, revoked_at FROM tokens WHERE owner_id = ? ORDER BY created_at")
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
    c.env.DB.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE id = ?2 AND owner_id = ?3 AND revoked_at IS NULL").bind(nowIso(), id, owner),
    // An inbox another live token can still use is left alone.
    c.env.DB
      .prepare(
        "UPDATE inboxes SET expires_at = ?1 WHERE owner_id = ?2 AND deleted_at IS NULL AND keep = 1 " +
          "AND (created_by_token = ?3 OR assigned_token = ?3) AND (expires_at IS NULL OR expires_at > ?1) " +
          "AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.id IN (inboxes.created_by_token, inboxes.assigned_token) AND t.revoked_at IS NULL)",
      )
      .bind(expiresAt, owner, id),
    // A revoked token's v1 webhook would never fire again; its URL and secret go now.
    c.env.DB.prepare("DELETE FROM webhooks WHERE token_id = ? AND owner_id = ?").bind(id, owner),
    // A replacement POST /api/recover issued for it, not yet used, goes too.
    c.env.DB.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE replaces_token_id = ?2 AND owner_id = ?3 AND revoked_at IS NULL").bind(nowIso(), id, owner),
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

interface OwnerInboxRow {
  inbox_id: string;
  address: string;
  created_at: string;
  expires_at: string | null;
  keep: number;
  created_by_token: string | null;
  assigned_token: string | null;
  message_count: number;
}

export async function listOwnerInboxes(c: Context<AppEnv>) {
  const rows = await c.env.DB
    .prepare(
      "SELECT id AS inbox_id, address, created_at, expires_at, keep, created_by_token, assigned_token, " +
        `(SELECT COUNT(*) FROM (SELECT 1 FROM messages m WHERE m.inbox_id = inboxes.id LIMIT ${MESSAGE_COUNT_CAP})) AS message_count ` +
        "FROM inboxes WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .bind(ownerId(c), nowIso(), OWNER_INBOX_LIMIT)
    .all<OwnerInboxRow>();
  return c.json({ inboxes: rows.results.map((r) => ({ ...r, keep: r.keep === 1, message_count_capped: r.message_count >= MESSAGE_COUNT_CAP })) });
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
export async function rawEmail(c: Context<AppEnv>) {
  const id = c.req.param("id")!;
  const row = EMAIL_ID.test(id)
    ? await c.env.DB
        .prepare("SELECT m.r2_key, m.body_retained FROM messages m JOIN inboxes i ON i.id = m.inbox_id WHERE m.id = ? AND i.owner_id = ? AND i.deleted_at IS NULL")
        .bind(id, ownerId(c))
        .first<{ r2_key: string | null; body_retained: number }>()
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
    },
  });
}
