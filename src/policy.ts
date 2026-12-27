// src/policy.ts
import { sha256Hex } from "./lib/crypto";
import { ApiError } from "./lib/errors";
import { nowIso } from "./lib/time";

export type Profile = "sandbox" | "reader" | "full";
const RANK: Record<Profile, number> = { sandbox: 0, reader: 1, full: 2 };

export const atLeast = (profile: Profile, min: Profile) => RANK[profile] >= RANK[min];

export type Tier = "verified" | "unclaimed";

// `unclaimed: true` lets a token whose owner has not been approved by a human (POST /v2/start) use the route.
// Deny by default: without it, an unclaimed token gets 403 claim_required.
export type RouteRule = { auth: "none" } | { auth: "owner" } | { auth: "agent"; minProfile: Profile; unclaimed?: true };

// Never `unclaimed: true`: an agent no human has approved gets nothing of v1's (and is Sandbox anyway).
const FULL: RouteRule = { auth: "agent", minProfile: "full" };

// Deny by default: a route can only be registered if it has a rule here (see src/api/app.ts).
export const ROUTES: Record<string, RouteRule> = {
  "GET /health": { auth: "none" },
  "POST /v2/owners": { auth: "none" },
  "POST /v2/owners/verify": { auth: "none" },
  "POST /v2/owners/recover": { auth: "none" },
  "POST /v2/telemetry": { auth: "none" },
  "POST /v2/start": { auth: "none" },
  "POST /v2/start/poll": { auth: "none" },
  // HTML pages for the human (src/api/go.ts).
  "GET /go/:code": { auth: "none" },
  "POST /go/:code": { auth: "none" },
  "GET /go/link/:token": { auth: "none" },
  "POST /go/link/:token": { auth: "none" },
  "GET /go/notice/:token": { auth: "none" },
  "POST /go/notice/:token": { auth: "none" },
  "POST /v2/tokens": { auth: "owner" },
  "GET /v2/tokens": { auth: "owner" },
  "PATCH /v2/tokens/:id": { auth: "owner" },
  "DELETE /v2/tokens/:id": { auth: "owner" },
  "PUT /v2/settings": { auth: "owner" },
  "GET /v2/owner/inboxes": { auth: "owner" },
  "DELETE /v2/owner/inboxes/:id": { auth: "owner" },
  "GET /v2/audit": { auth: "owner" },
  "GET /v2/emails/:id/raw": { auth: "owner" },
  // Not open to unclaimed tokens: what a token may do is only worth asking once a human has approved it.
  "GET /v2/me": { auth: "agent", minProfile: "sandbox" },
  "POST /v2/inboxes": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "DELETE /v2/inboxes/:id": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "GET /v2/inboxes/:id/code": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "GET /v2/inboxes/:id/emails": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "POST /v2/demo/send": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  // v1-compatible paths (spec section 9): Full tokens only.
  "GET /api/mail": FULL,
  "GET /api/mail/otp": FULL,
  "GET /api/mail/search": FULL,
  "GET /api/mail/sent": FULL,
  "GET /api/mail/threads": FULL,
  "GET /api/mail/threads/:id": FULL,
  "POST /api/mail/send": FULL,
  "GET /api/mail/:id": FULL,
  "PATCH /api/mail/:id": FULL,
  "DELETE /api/mail/:id": FULL,
  "PUT /api/webhook": FULL,
  "GET /api/webhook": FULL,
  "DELETE /api/webhook": FULL,
  "DELETE /api/addresses/me": FULL,
  "GET /api/auth/status": FULL,
  "POST /api/auth/verify-recovery/request": FULL,
  "POST /api/auth/verify-recovery/confirm": FULL,
  // v1's unauthenticated paths: signup is gone; recovery serves migrated addresses only.
  "POST /api/addresses": { auth: "none" },
  "POST /api/recover": { auth: "none" },
  // Bounce and complaint events from the email provider. The handler checks the provider's signature.
  "POST /internal/resend/events": { auth: "none" },
};

// The tools a client may offer for each profile, with the routes each one calls. GET /v2/me returns them, so
// clients (MCP tools/list, CLI help) never offer a tool the server would refuse. v1 tools need a v1 address.
export const TOOLS: Record<string, { profile: Profile; v1?: true; routes: string[] }> = {
  create_inbox: { profile: "sandbox", routes: ["POST /v2/inboxes"] },
  wait_for_code: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/code"] },
  wait_for_email: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/emails"] },
  list_emails: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/emails", "GET /v2/inboxes"] },
  delete_inbox: { profile: "sandbox", routes: ["DELETE /v2/inboxes/:id"] },
  shellmail_inbox: { profile: "full", v1: true, routes: ["GET /api/mail"] },
  shellmail_read: { profile: "full", v1: true, routes: ["GET /api/mail/:id"] },
  shellmail_otp: { profile: "full", v1: true, routes: ["GET /api/mail/otp"] },
  shellmail_send: { profile: "full", v1: true, routes: ["POST /api/mail/send"] },
  shellmail_search: { profile: "full", v1: true, routes: ["GET /api/mail/search"] },
  shellmail_sent: { profile: "full", v1: true, routes: ["GET /api/mail/sent"] },
  shellmail_delete: { profile: "full", v1: true, routes: ["DELETE /api/mail/:id"] },
  shellmail_mark_read: { profile: "full", v1: true, routes: ["PATCH /api/mail/:id"] },
  shellmail_threads: { profile: "full", v1: true, routes: ["GET /api/mail/threads"] },
  shellmail_thread: { profile: "full", v1: true, routes: ["GET /api/mail/threads/:id"] },
};

export function toolsFor(profile: Profile, hasV1Address: boolean): string[] {
  return Object.entries(TOOLS)
    .filter(([, t]) => atLeast(profile, t.profile) && (!t.v1 || hasV1Address))
    .map(([name]) => name);
}

export type Principal =
  | { kind: "owner"; ownerId: string }
  | { kind: "agent"; ownerId: string; tokenId: string; profile: Profile; tier: Tier }
  | { kind: "anonymous" }
  | { kind: "invalid" };

// How agent tokens are stored. Migrated v1 tokens (sm_) are stored as SHA-256 hex like v2's (sma_), whatever
// form v1 kept them in (the migration converts). A scheme is added here only if v1's storage cannot be
// converted; see docs/migration.md, "Token storage".
export const HASH_SCHEMES: Record<string, (secret: string) => Promise<string>> = { sha256: sha256Hex };
const SCHEMES_FOR = { sma_: ["sha256"], sm_: Object.keys(HASH_SCHEMES) } as const;

type TokenRow = { id: string; owner_id: string; profile: Profile; tier: Tier; replaces_token_id: string | null };

async function findToken(db: D1Database, secret: string, schemes: readonly string[]): Promise<TokenRow | null> {
  for (const scheme of schemes) {
    const row = await db
      // An unclaimed owner's token ends at its expiry, whether or not retention has purged it yet.
      .prepare(
        "SELECT t.id, t.owner_id, t.profile, o.tier, t.replaces_token_id FROM tokens t JOIN owners o ON o.id = t.owner_id " +
          "WHERE t.token_hash = ?1 AND t.hash_scheme = ?2 AND t.revoked_at IS NULL AND (o.tier = 'verified' OR o.unclaimed_expires_at > ?3)",
      )
      .bind(await HASH_SCHEMES[scheme]!(secret), scheme, nowIso())
      .first<TokenRow>();
    if (row) return row;
  }
  return null;
}

// The first use of a token POST /api/recover issued: it takes over the old token's address, webhook and sends, and
// the old token (and any other replacement for it) stops working. One batch, so the address is never left
// without a token. Every step holds only while this token is still a live replacement for oldId, and that
// mark is cleared last: a replacement revoked meanwhile, or one that lost to another, changes nothing and is
// refused. Running it twice (two first requests with the same token) changes nothing more.
const STILL_REPLACING = "EXISTS (SELECT 1 FROM tokens WHERE id = ?1 AND replaces_token_id = ?2 AND revoked_at IS NULL)";

async function activateReplacement(db: D1Database, tokenId: string, oldId: string): Promise<boolean> {
  const now = nowIso();
  const results = await db.batch([
    db.prepare(`UPDATE inboxes SET assigned_token = ?1 WHERE assigned_token = ?2 AND keep = 1 AND ${STILL_REPLACING}`).bind(tokenId, oldId),
    db.prepare(`UPDATE webhooks SET token_id = ?1, v2_changed_at = ?3 WHERE token_id = ?2 AND ${STILL_REPLACING}`).bind(tokenId, oldId, now),
    // Its sends too: they count toward the daily quota and the bounce window, and late bounces suspend the live token.
    db.prepare(`UPDATE sent_messages SET token_id = ?1 WHERE token_id = ?2 AND ${STILL_REPLACING}`).bind(tokenId, oldId),
    db
      .prepare(`UPDATE tokens SET revoked_at = ?3, v2_changed_at = ?3 WHERE (id = ?2 OR (replaces_token_id = ?2 AND id != ?1)) AND revoked_at IS NULL AND ${STILL_REPLACING}`)
      .bind(tokenId, oldId, now),
    // Last: clears the mark. The old token's sending suspension, if any, comes along (see POST /api/recover).
    db
      .prepare(
        "UPDATE tokens SET replaces_token_id = NULL, send_suspended_at = COALESCE(send_suspended_at, (SELECT o.send_suspended_at FROM tokens o WHERE o.id = ?2)) " +
          "WHERE id = ?1 AND replaces_token_id = ?2 AND revoked_at IS NULL",
      )
      .bind(tokenId, oldId),
    db.prepare("SELECT 1 FROM tokens WHERE id = ? AND revoked_at IS NULL").bind(tokenId),
  ]);
  return results.at(-1)!.results.length === 1;
}

// `frozen` (WRITES_FROZEN=on): authentication writes nothing. A replacement's first use would revoke the v1
// token and move its address, so it is refused; and no use is recorded.
export async function authenticate(db: D1Database, header: string | undefined, { frozen = false } = {}): Promise<Principal> {
  if (!header) return { kind: "anonymous" };
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return { kind: "invalid" };
  const secret = m[1]!;
  if (secret.startsWith("smo_")) {
    const hash = await sha256Hex(secret);
    // An unclaimed owner's key hash is random and never handed out; it is refused here all the same.
    const row = await db.prepare("SELECT id FROM owners WHERE owner_key_hash = ? AND tier = 'verified'").bind(hash).first<{ id: string }>();
    return row ? { kind: "owner", ownerId: row.id } : { kind: "invalid" };
  }
  const prefix = secret.startsWith("sma_") ? "sma_" : secret.startsWith("sm_") ? "sm_" : null;
  if (!prefix) return { kind: "invalid" };
  const row = await findToken(db, secret, SCHEMES_FOR[prefix]);
  if (!row) return { kind: "invalid" };
  if (row.replaces_token_id && frozen) throw new ApiError(503, "writes_frozen", "This server is not taking changes right now.", "Try again later.");
  if (row.replaces_token_id && !(await activateReplacement(db, row.id, row.replaces_token_id))) return { kind: "invalid" };
  if (!frozen) await db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
  return { kind: "agent", ownerId: row.owner_id, tokenId: row.id, profile: row.profile, tier: row.tier };
}

// app.ts adds the session's verify_url to next_step when it can find one.
export const claimRequired = (verifyUrl?: string) =>
  new ApiError(
    403,
    "claim_required",
    "This agent has not been approved by its human yet, so only the demo inbox works.",
    verifyUrl ? `Ask your human to open ${verifyUrl} and approve this agent.` : "Ask your human to open the verify_url from POST /v2/start and approve this agent.",
    verifyUrl ? { verify_url: verifyUrl } : {},
  );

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
    // Written as "allowed only if", so an unknown tier is refused everywhere.
    if (!(p.tier === "verified" || (p.tier === "unclaimed" && rule.unclaimed === true))) throw claimRequired();
    return;
  }
  if (rule.auth === "owner") return;
  // Any other rule kind is denied, so adding a new kind can't open a route by accident.
  throw new ApiError(403, "forbidden", "This endpoint is not available.", "Check the API documentation.");
}
