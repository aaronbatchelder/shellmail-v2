// src/policy.ts
import { sha256Hex } from "./lib/crypto";
import { ApiError } from "./lib/errors";
import { nowIso } from "./lib/time";

export type Profile = "sandbox" | "reader" | "full";
const RANK: Record<Profile, number> = { sandbox: 0, reader: 1, full: 2 };

export type RouteRule = { auth: "none" } | { auth: "owner" } | { auth: "agent"; minProfile: Profile };

// Deny by default: a route can only be registered if it has a rule here (see src/api/app.ts).
export const ROUTES: Record<string, RouteRule> = {
  "GET /health": { auth: "none" },
  "POST /v2/owners": { auth: "none" },
  "POST /v2/owners/verify": { auth: "none" },
  "POST /v2/owners/recover": { auth: "none" },
  "POST /v2/telemetry": { auth: "none" },
  "POST /v2/tokens": { auth: "owner" },
  "GET /v2/tokens": { auth: "owner" },
  "DELETE /v2/tokens/:id": { auth: "owner" },
  "PUT /v2/settings": { auth: "owner" },
  "GET /v2/owner/inboxes": { auth: "owner" },
  "DELETE /v2/owner/inboxes/:id": { auth: "owner" },
  "GET /v2/audit": { auth: "owner" },
  "GET /v2/emails/:id/raw": { auth: "owner" },
  "POST /v2/inboxes": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes": { auth: "agent", minProfile: "sandbox" },
  "DELETE /v2/inboxes/:id": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes/:id/code": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes/:id/emails": { auth: "agent", minProfile: "sandbox" },
};

export type Principal =
  | { kind: "owner"; ownerId: string }
  | { kind: "agent"; ownerId: string; tokenId: string; profile: Profile }
  | { kind: "anonymous" }
  | { kind: "invalid" };

export async function authenticate(db: D1Database, header: string | undefined): Promise<Principal> {
  if (!header) return { kind: "anonymous" };
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return { kind: "invalid" };
  const secret = m[1];
  const hash = await sha256Hex(secret);
  if (secret.startsWith("smo_")) {
    const row = await db.prepare("SELECT id FROM owners WHERE owner_key_hash = ?").bind(hash).first<{ id: string }>();
    return row ? { kind: "owner", ownerId: row.id } : { kind: "invalid" };
  }
  if (secret.startsWith("sma_")) {
    const row = await db
      .prepare("SELECT id, owner_id, profile FROM tokens WHERE token_hash = ? AND revoked_at IS NULL")
      .bind(hash)
      .first<{ id: string; owner_id: string; profile: Profile }>();
    if (!row) return { kind: "invalid" };
    await db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
    return { kind: "agent", ownerId: row.owner_id, tokenId: row.id, profile: row.profile };
  }
  return { kind: "invalid" };
}

export function authorize(rule: RouteRule, p: Principal): void {
  if (rule.auth === "none") return;
  if (p.kind === "anonymous" || p.kind === "invalid") {
    throw new ApiError(401, "unauthorized", "Missing or invalid credentials.", "Send Authorization: Bearer <token>.");
  }
  if (rule.auth === "owner" && p.kind !== "owner") {
    throw new ApiError(403, "wrong_credential", "This endpoint needs the owner key, not an agent token.", "Ask your human to do this with their owner key.");
  }
  if (rule.auth === "agent") {
    if (p.kind !== "agent") {
      throw new ApiError(403, "wrong_credential", "This endpoint needs an agent token, not the owner key.", "Create an agent token with POST /v2/tokens and use it here.");
    }
    // Written as "not at least" so an unknown profile value (undefined rank) is denied.
    if (!(RANK[p.profile] >= RANK[rule.minProfile])) {
      throw new ApiError(403, "not_in_profile", `This tool needs the ${rule.minProfile} profile; this token has ${p.profile}.`, "Ask your owner to change this token's profile.", { required_profile: rule.minProfile });
    }
    return;
  }
  if (rule.auth === "owner") return;
  // Any other rule kind is denied, so adding a new kind can't open a route by accident.
  throw new ApiError(403, "forbidden", "This endpoint is not available.", "Check the API documentation.");
}
