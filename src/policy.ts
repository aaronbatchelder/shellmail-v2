// src/policy.ts
import { sha256Hex } from "./lib/crypto";
import { ApiError } from "./lib/errors";
import { nowIso } from "./lib/time";

export type Profile = "sandbox" | "reader" | "full";
const RANK: Record<Profile, number> = { sandbox: 0, reader: 1, full: 2 };

// 'blocked' (scripts/block-owner.mjs) never authenticates: the queries below accept only the two tiers here.
export type Tier = "verified" | "unclaimed";

// `unclaimed: true` lets a token whose owner has not been approved by a human (POST /v2/start) use the route.
// Deny by default: without it, an unclaimed token gets 403 claim_required.
export type RouteRule = { auth: "none" } | { auth: "owner" } | { auth: "agent"; minProfile: Profile; unclaimed?: true };

// Deny by default: a route can only be registered if it has a rule here (see src/api/app.ts).
export const ROUTES: Record<string, RouteRule> = {
  "GET /health": { auth: "none" },
  // Public trust pages and agent guides (src/api/trust.ts).
  "GET /abuse": { auth: "none" },
  "GET /.well-known/security.txt": { auth: "none" },
  "GET /domains": { auth: "none" },
  "GET /agents.md": { auth: "none" },
  "GET /llms.txt": { auth: "none" },
  "POST /v2/owners": { auth: "none" },
  "POST /v2/owners/verify": { auth: "none" },
  "POST /v2/owners/recover": { auth: "none" },
  // HTML pages for the two above, with the Turnstile widget (src/api/owner-pages.ts).
  "GET /signup": { auth: "none" },
  "POST /signup": { auth: "none" },
  "GET /recover": { auth: "none" },
  "POST /recover": { auth: "none" },
  "POST /v2/telemetry": { auth: "none" },
  // A site asking not to get ShellMail inboxes (src/api/optout.ts).
  "POST /v2/optout": { auth: "none" },
  "POST /v2/start": { auth: "none" },
  "POST /v2/start/poll": { auth: "none" },
  // HTML pages for the human (src/api/go.ts).
  "GET /go/:token": { auth: "none" },
  "POST /go/:token": { auth: "none" },
  "GET /go/link/:token": { auth: "none" },
  "POST /go/link/:token": { auth: "none" },
  "GET /go/notice/:token": { auth: "none" },
  "POST /go/notice/:token": { auth: "none" },
  "POST /v2/tokens": { auth: "owner" },
  "GET /v2/tokens": { auth: "owner" },
  "DELETE /v2/tokens/:id": { auth: "owner" },
  "PUT /v2/settings": { auth: "owner" },
  "GET /v2/owner/inboxes": { auth: "owner" },
  "DELETE /v2/owner/inboxes/:id": { auth: "owner" },
  "GET /v2/audit": { auth: "owner" },
  "GET /v2/emails/:id/raw": { auth: "owner" },
  "POST /v2/inboxes": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "DELETE /v2/inboxes/:id": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "GET /v2/inboxes/:id/code": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "GET /v2/inboxes/:id/emails": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  "POST /v2/demo/send": { auth: "agent", minProfile: "sandbox", unclaimed: true },
  // An unclaimed token sees only that it waits for approval, and the link (src/api/me.ts).
  "GET /v2/me": { auth: "agent", minProfile: "sandbox", unclaimed: true },
};

export type Principal =
  | { kind: "owner"; ownerId: string }
  | { kind: "agent"; ownerId: string; tokenId: string; profile: Profile; tier: Tier }
  | { kind: "anonymous" }
  | { kind: "invalid" };

export async function authenticate(db: D1Database, header: string | undefined): Promise<Principal> {
  if (!header) return { kind: "anonymous" };
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return { kind: "invalid" };
  const secret = m[1];
  const hash = await sha256Hex(secret);
  if (secret.startsWith("smo_")) {
    // An unclaimed owner's key hash is random and never handed out; it is refused here all the same.
    const row = await db.prepare("SELECT id FROM owners WHERE owner_key_hash = ? AND tier = 'verified'").bind(hash).first<{ id: string }>();
    return row ? { kind: "owner", ownerId: row.id } : { kind: "invalid" };
  }
  if (secret.startsWith("sma_")) {
    const row = await db
      // An unclaimed owner's token ends at its expiry, whether or not retention has purged it yet. The expiry counts
      // only for an unclaimed owner: one blocked by hand that kept its expiry is refused all the same.
      .prepare(
        "SELECT t.id, t.owner_id, t.profile, o.tier FROM tokens t JOIN owners o ON o.id = t.owner_id WHERE t.token_hash = ?1 AND t.revoked_at IS NULL " +
          "AND (o.tier = 'verified' OR (o.tier = 'unclaimed' AND o.unclaimed_expires_at > ?2))",
      )
      .bind(hash, nowIso())
      .first<{ id: string; owner_id: string; profile: Profile; tier: Tier }>();
    if (!row) return { kind: "invalid" };
    await db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
    return { kind: "agent", ownerId: row.owner_id, tokenId: row.id, profile: row.profile, tier: row.tier };
  }
  return { kind: "invalid" };
}

export const UNAUTHORIZED_NEXT_STEP = "Use a valid agent token, sent as the header Authorization: Bearer <token>. If you have none, start a new session (POST /v2/start).";

// app.ts adds the session's verify_url to next_step when it can find one.
export const claimRequired = (verifyUrl?: string) =>
  new ApiError(
    403,
    "claim_required",
    "This agent has not been approved by its human yet, so only the demo inbox works.",
    // The token itself is what gets approved (src/api/go.ts): it is never replaced.
    `Give your human, and no one else, ${verifyUrl ?? "the verify_url your session start returned"} and your user_code: the page asks them to type the code to approve this agent. After that this same token works here; no new token is issued.`,
    verifyUrl ? { verify_url: verifyUrl } : {},
  );

export function authorize(rule: RouteRule, p: Principal): void {
  if (rule.auth === "none") return;
  if (p.kind === "anonymous" || p.kind === "invalid") {
    throw new ApiError(401, "unauthorized", "Missing or invalid credentials.", UNAUTHORIZED_NEXT_STEP);
  }
  if (rule.auth === "owner" && p.kind !== "owner") {
    throw new ApiError(403, "wrong_credential", "This endpoint needs the owner key, not an agent token.", "Ask your human to do this with their owner key.");
  }
  if (rule.auth === "agent") {
    if (p.kind !== "agent") {
      throw new ApiError(403, "wrong_credential", "This endpoint needs an agent token, not the owner key.", "Use an agent token here, not the owner key. The owner can create one (POST /v2/tokens).");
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
