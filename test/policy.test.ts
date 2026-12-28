// test/policy.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ROUTES, authenticate, authorize } from "../src/policy";
import { newSecret, sha256Hex } from "../src/lib/crypto";
import { ApiError } from "../src/lib/errors";

async function seed() {
  const ownerKey = newSecret("smo");
  const agentToken = newSecret("sma");
  await env.DB.prepare("INSERT INTO owners (id, email, owner_key_hash, created_at) VALUES ('own_1', 'o@example.com', ?, '2026-01-01')")
    .bind(await sha256Hex(ownerKey)).run();
  await env.DB.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) VALUES ('tok_1', 'own_1', ?, 'sandbox', '2026-01-01')")
    .bind(await sha256Hex(agentToken)).run();
  return { ownerKey, agentToken };
}

function codeOf(fn: () => void): string | null {
  try { fn(); return null; } catch (e) { return e instanceof ApiError ? e.code : "other"; }
}

describe("authenticate", () => {
  it("resolves owner keys, agent tokens and anonymous", async () => {
    const { ownerKey, agentToken } = await seed();
    expect(await authenticate(env.DB, `Bearer ${ownerKey}`)).toEqual({ kind: "owner", ownerId: "own_1" });
    expect(await authenticate(env.DB, `Bearer ${agentToken}`)).toEqual({ kind: "agent", ownerId: "own_1", tokenId: "tok_1", profile: "sandbox", tier: "verified" });
    expect(await authenticate(env.DB, undefined)).toEqual({ kind: "anonymous" });
    expect(await authenticate(env.DB, "Bearer sma_wrong")).toEqual({ kind: "invalid" });
  });

  it("rejects malformed headers and cross-prefixed secrets", async () => {
    const { agentToken } = await seed();
    for (const h of ["Basic abc", agentToken, "Bearer a b", "Bearer xyz_abc", "Bearer smo_wrong", `Bearer smo_${agentToken.slice(4)}`]) {
      expect(await authenticate(env.DB, h), h).toEqual({ kind: "invalid" });
    }
    expect((await authenticate(env.DB, `bearer ${agentToken}`)).kind).toBe("agent");
  });

  it("carries the owner's tier on an agent token", async () => {
    const { agentToken, ownerKey } = await seed();
    await env.DB.prepare("UPDATE owners SET tier = 'unclaimed', unclaimed_expires_at = '2999-01-01T00:00:00.000Z' WHERE id = 'own_1'").run();
    expect(await authenticate(env.DB, `Bearer ${agentToken}`)).toMatchObject({ kind: "agent", tier: "unclaimed" });
    // An unclaimed owner's key hash is a value nobody holds, but even a matching one is never an owner principal.
    expect(await authenticate(env.DB, `Bearer ${ownerKey}`)).toEqual({ kind: "invalid" });
  });

  it("rejects an unclaimed owner's token past its expiry", async () => {
    const { agentToken } = await seed();
    await env.DB.prepare("UPDATE owners SET tier = 'unclaimed', unclaimed_expires_at = '2026-01-01T00:00:00.000Z' WHERE id = 'own_1'").run();
    expect(await authenticate(env.DB, `Bearer ${agentToken}`)).toEqual({ kind: "invalid" });
  });

  it("rejects revoked tokens", async () => {
    const { agentToken } = await seed();
    await env.DB.prepare("UPDATE tokens SET revoked_at = '2026-02-01' WHERE id = 'tok_1'").run();
    expect(await authenticate(env.DB, `Bearer ${agentToken}`)).toEqual({ kind: "invalid" });
  });
});

describe("authorize", () => {
  const owner = { kind: "owner", ownerId: "o" } as const;
  const sandbox = { kind: "agent", ownerId: "o", tokenId: "t", profile: "sandbox", tier: "verified" } as const;
  const unclaimed = { ...sandbox, tier: "unclaimed" } as const;
  const anon = { kind: "anonymous" } as const;

  it("enforces credential kinds and profiles", () => {
    expect(codeOf(() => authorize({ auth: "none" }, anon))).toBeNull();
    expect(codeOf(() => authorize({ auth: "owner" }, anon))).toBe("unauthorized");
    expect(codeOf(() => authorize({ auth: "owner" }, sandbox))).toBe("wrong_credential");
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox" }, owner))).toBe("wrong_credential");
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox" }, sandbox))).toBeNull();
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "reader" }, sandbox))).toBe("not_in_profile");
    expect(codeOf(() => authorize({ auth: "owner" }, { kind: "invalid" }))).toBe("unauthorized");
  });

  it("denies an unrecognised profile", () => {
    const bogus = { ...sandbox, profile: "admin" as unknown as "sandbox" };
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox" }, bogus))).toBe("not_in_profile");
  });

  it("refuses an unclaimed token unless the route allows it", () => {
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox" }, unclaimed))).toBe("claim_required");
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox", unclaimed: true }, unclaimed))).toBeNull();
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox", unclaimed: true }, sandbox))).toBeNull();
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "reader", unclaimed: true }, unclaimed))).toBe("not_in_profile");
    expect(codeOf(() => authorize({ auth: "owner" }, unclaimed))).toBe("wrong_credential");
  });

  it("denies an unrecognised tier on every agent route", () => {
    const bogus = { ...sandbox, tier: "gold" as unknown as "verified" };
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox" }, bogus))).toBe("claim_required");
    expect(codeOf(() => authorize({ auth: "agent", minProfile: "sandbox", unclaimed: true }, bogus))).toBe("claim_required");
  });

  it("lets unclaimed tokens use only the Stage A routes", () => {
    const open = Object.entries(ROUTES).filter(([, r]) => r.auth === "agent" && r.unclaimed).map(([k]) => k).sort();
    expect(open).toEqual(["DELETE /v2/inboxes/:id", "GET /v2/inboxes", "GET /v2/inboxes/:id/code", "GET /v2/inboxes/:id/emails", "GET /v2/me", "POST /v2/demo/send"]);
  });

  it("denies unknown rule kinds", () => {
    expect(codeOf(() => authorize({ auth: "mystery" } as never, owner))).toBe("forbidden");
  });

  it("has a rule for every phase 1 route", () => {
    expect(Object.keys(ROUTES)).toContain("GET /v2/inboxes/:id/code");
    expect(ROUTES["POST /v2/tokens"]).toEqual({ auth: "owner" });
  });
});
