// test/full-tokens.test.ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_ACTIVE_INBOXES_PER_OWNER } from "../src/api/inboxes";
import { newSecret, sha256Hex } from "../src/lib/crypto";
import { memoryOutbox } from "../src/mailer";
import { authenticate } from "../src/policy";
import { call, signup } from "./helpers";
import { migratedAccount } from "./v1-helpers";

const create = (owner: string, body: object) => call("POST", "/v2/tokens", { token: owner, body });
const me = async (token: string) => (await call("GET", "/v2/me", { token })).json;
// An owner the operator has opted in to Full tokens (FULL_TOKEN_POLICY "operator", the default).
async function fullOwner(email?: string) {
  const o = await signup(email);
  await env.DB.prepare("UPDATE owners SET full_tokens_allowed = 1").run();
  return o;
}

describe("who may create Full tokens", () => {
  it("nobody by default: Full needs the operator's opt-in, and a refusal spends no hourly allowance", async () => {
    const { owner_key } = await signup();
    for (let i = 0; i < 25; i++) expect((await create(owner_key, { profile: "full" })).json.error).toBe("full_not_enabled");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE profile = 'full'").first<{ n: number }>())!.n).toBe(0);
    expect((await create(owner_key, {})).status).toBe(201);
  });

  it("under FULL_TOKEN_POLICY age:N, owners at least N days old", async () => {
    const { owner_key } = await signup();
    const as = (policy: string) => call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full" }, env: { FULL_TOKEN_POLICY: policy } as never });
    expect((await as("age:30")).json.error).toBe("full_not_enabled");
    await env.DB.prepare("UPDATE owners SET created_at = '2026-01-01T00:00:00.000Z'").run();
    expect((await as("age:30")).status).toBe(201);
  });

  it("keeps the live-token cap on the Full path, without leaving an inbox behind", async () => {
    const { owner_key } = await fullOwner();
    const owner = (await env.DB.prepare("SELECT id FROM owners").first<{ id: string }>())!.id;
    await env.DB.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) SELECT 'tok_fill' || value, ?, 'h' || value, 'sandbox', '2026-12-01' FROM json_each(?)")
      .bind(owner, JSON.stringify(Array.from({ length: 49 }, (_, i) => i)))
      .run();
    expect((await create(owner_key, { profile: "full", address: "one-too-many" })).json.error).toBe("too_many_tokens");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes WHERE keep = 1 AND assigned_token IS NOT NULL").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("a refused Full token", () => {
  afterEach(() => vi.restoreAllMocks());
  const fullTokens = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE profile = 'full'").first<{ n: number }>())!.n;

  // Never written, rather than written and deleted after: a failed or interrupted delete would strand it.
  it.each([
    ["the owner's inbox cap", "own-box", "too_many_inboxes", 429],
    ["a reserved v1 name", "held-name", "address_taken", 409],
  ] as const)("is never written at %s", async (_name, address, error, status) => {
    const { owner_key } = await fullOwner();
    const owner = (await env.DB.prepare("SELECT id FROM owners").first<{ id: string }>())!.id;
    if (error === "too_many_inboxes") {
      await env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, keep, created_at) SELECT 'ibx_fill' || value, ?, 'fill' || value || '@shellmail.test', 1, '2026-12-01' FROM json_each(?)")
        .bind(owner, JSON.stringify(Array.from({ length: MAX_ACTIVE_INBOXES_PER_OWNER }, (_, i) => i)))
        .run();
    } else {
      await env.DB.prepare("INSERT INTO v1_reserved_names (local, reason) VALUES (?, 'v1')").bind(address).run();
    }
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("DELETE FROM tokens")) throw new Error("interrupted");
      return prepare(sql);
    });
    const r = await create(owner_key, { profile: "full", address });
    expect([r.status, r.json.error]).toEqual([status, error]);
    expect(await fullTokens()).toBe(0);
  });
});

describe("POST /v2/tokens with profile full", () => {
  it("creates a token with a persistent address of the owner's choosing", async () => {
    const { owner_key } = await fullOwner();
    const r = await create(owner_key, { profile: "full", address: "my-agent", label: "bot" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ profile: "full", address: "my-agent@shellmail.test", send_quota_daily: 10 });
    expect(r.json.token).toMatch(/^sma_/);
    expect(await me(r.json.token)).toMatchObject({ profile: "full", v1_address: "my-agent@shellmail.test" });
    const inbox = await env.DB.prepare("SELECT keep, expires_at, origin, message_ttl_days FROM inboxes").first();
    expect(inbox).toEqual({ keep: 1, expires_at: null, origin: "v2", message_ttl_days: null });
  });

  it("picks a random address for auto, and refuses taken, reserved and malformed names", async () => {
    const { owner_key } = await fullOwner();
    expect((await create(owner_key, { profile: "full" })).json.address).toMatch(/^[a-z2-7]{10}@shellmail\.test$/);
    await create(owner_key, { profile: "full", address: "taken" });
    expect((await create(owner_key, { profile: "full", address: "taken" })).json.error).toBe("address_taken");
    for (const bad of ["postmaster", "billing", "shellmail", "verify", "a+b", "-x", "x..y", "UPPER CASE", "a".repeat(65)]) {
      expect((await create(owner_key, { profile: "full", address: bad })).json.error, bad).toBe("invalid_address");
    }
    // A refused name leaves no token behind.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE profile = 'full'").first<{ n: number }>())!.n).toBe(2);
  });

  it("refuses demo and the local parts of DEMO_FROM and MAIL_FROM, read when the request arrives", async () => {
    const { owner_key } = await fullOwner();
    const as = (address: string, vars: object = {}) => call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full", address }, env: vars as never });
    expect((await as("demo")).json.error).toBe("invalid_address");
    const vars = { DEMO_FROM: "Try-Bot@shellmail.test", MAIL_FROM: "ShellMail <Codes.Sender@shellmail.test>" };
    expect((await as("try-bot", vars)).json.error).toBe("invalid_address");
    expect((await as("codes.sender", vars)).json.error).toBe("invalid_address");
    // Without those settings the same names are ordinary.
    expect((await as("try-bot")).status).toBe(201);
  });

  it("caps the quota of a new Full token at 10", async () => {
    const { owner_key } = await fullOwner();
    expect((await create(owner_key, { profile: "full", send_quota_daily: 50 })).json).toMatchObject({ error: "invalid_quota", max: 10 });
    expect((await create(owner_key, { profile: "full", send_quota_daily: 3 })).json.send_quota_daily).toBe(3);
  });
});

describe("PATCH /v2/tokens/:id", () => {
  async function ownerOfMigrated(plan: "free" | "reef" = "reef") {
    const a = await migratedAccount({ email: "owner@example.com", plan });
    const { owner_key } = await signup("owner@example.com");
    return { a, owner_key };
  }

  it("lowers a migrated token to Sandbox and raises it back", async () => {
    const { a, owner_key } = await ownerOfMigrated();
    const patch = (body: object) => call("PATCH", `/v2/tokens/${a.tokenId}`, { token: owner_key, body });
    expect((await patch({ profile: "sandbox", label: "lowered" })).json.token).toMatchObject({ profile: "sandbox", label: "lowered" });
    expect(await me(a.token)).toMatchObject({ profile: "sandbox", v1_address: null });
    expect((await patch({ profile: "full" })).json.token).toMatchObject({ profile: "full" });
    expect(await me(a.token)).toMatchObject({ profile: "full", v1_address: a.address });
    const audit = await env.DB.prepare("SELECT detail_json FROM audit_log WHERE action = 'PATCH /v2/tokens/:id' ORDER BY id LIMIT 1").first<{ detail_json: string }>();
    expect(JSON.parse(audit!.detail_json)).toEqual({ changed: ["profile", "label"] });
  });

  it("raises to Full only while the owner may still create Full tokens", async () => {
    const { a, owner_key } = await ownerOfMigrated();
    const patch = (body: object) => call("PATCH", `/v2/tokens/${a.tokenId}`, { token: owner_key, body });
    expect((await patch({ profile: "sandbox" })).status).toBe(200);
    await env.DB.prepare("UPDATE owners SET full_tokens_allowed = 0 WHERE id = ?").bind(a.ownerId).run();
    const r = await patch({ profile: "full" });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("full_not_enabled");
    expect(await me(a.token)).toMatchObject({ profile: "sandbox" });
    // Lowering, labels and quotas need no opt-in.
    expect((await patch({ label: "x", profile: "sandbox" })).status).toBe(200);
  });

  // purgeInbox expires the inbox first and marks it deleted only once R2 is clean, which can wait an hour.
  it("refuses Full for a token whose address has expired but is not yet purged", async () => {
    const { a, owner_key } = await ownerOfMigrated();
    const patch = (body: object) => call("PATCH", `/v2/tokens/${a.tokenId}`, { token: owner_key, body });
    expect((await patch({ profile: "sandbox" })).status).toBe(200);
    await env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE assigned_token = ?").bind(a.tokenId).run();
    expect((await patch({ profile: "full" })).json.error).toBe("needs_address");
  });

  it("keeps a quota within the token's plan, and refuses Full for a token without an address", async () => {
    const { a, owner_key } = await ownerOfMigrated("reef");
    const patch = (id: string, body: object) => call("PATCH", `/v2/tokens/${id}`, { token: owner_key, body });
    expect((await patch(a.tokenId, { send_quota_daily: 100 })).status).toBe(200);
    expect((await patch(a.tokenId, { send_quota_daily: 101 })).json).toMatchObject({ error: "invalid_quota", max: 100 });
    const sandbox = (await create(owner_key, {})).json;
    expect((await patch(sandbox.id, { profile: "full" })).json.error).toBe("needs_address");
    expect((await patch(sandbox.id, { profile: "reader" })).json.error).toBe("profile_unavailable");
    expect((await patch(sandbox.id, { owner_id: "x" })).json.error).toBe("invalid_field");
    expect((await patch(sandbox.id, {})).json.error).toBe("nothing_to_update");
  });
});

describe("owner codes", () => {
  it("record a migrated owner's email as verified on first owner-key issue", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await signup("owner@example.com");
    const row = await env.DB.prepare("SELECT email_verified_at FROM owners WHERE id = ?").bind(a.ownerId).first<{ email_verified_at: string | null }>();
    expect(row!.email_verified_at).not.toBeNull();
  });

  it("are only signup and recovery codes: another purpose's code is no owner key", async () => {
    await migratedAccount({ email: "owner@example.com" });
    await env.DB.prepare("INSERT INTO owner_codes (email, purpose, code_hash, expires_at) VALUES ('owner@example.com', 'tier:tok_x', ?, '2999-01-01T00:00:00.000Z')")
      .bind("8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92") // sha256("123456")
      .run();
    memoryOutbox.length = 0;
    const r = await call("POST", "/v2/owners/verify", { body: { email: "owner@example.com", code: "123456" } });
    expect(r.json.error).toBe("invalid_code");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes").first<{ n: number }>())!.n).toBe(1);
  });
});

describe("tokens on probation (Stage A)", () => {
  it("are never raised to Full while on probation", async () => {
    const { a, owner_key } = await (async () => {
      const a = await migratedAccount({ email: "owner@example.com" });
      const { owner_key } = await signup("owner@example.com");
      return { a, owner_key };
    })();
    // A migrated token lowered to Sandbox, then put on probation: the address is there, the profile is not.
    await call("PATCH", `/v2/tokens/${a.tokenId}`, { token: owner_key, body: { profile: "sandbox" } });
    await env.DB.prepare("UPDATE tokens SET probation_until = ? WHERE id = ?").bind(new Date(Date.now() + 86_400_000).toISOString(), a.tokenId).run();
    const r = await call("PATCH", `/v2/tokens/${a.tokenId}`, { token: owner_key, body: { profile: "full" } });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("on_probation");
    expect(await me(a.token)).toMatchObject({ profile: "sandbox" });
  });
});

describe("a replacement token's first use", () => {
  // A replacement for `oldId`, as POST /api/recover issues it.
  async function replacement(a: { tokenId: string; ownerId: string }, id: string) {
    const secret = newSecret("sma");
    await env.DB.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, replaces_token_id, created_at) VALUES (?, ?, ?, 'full', ?, ?)")
      .bind(id, a.ownerId, await sha256Hex(secret), a.tokenId, new Date().toISOString()).run();
    return secret;
  }
  // env.DB, with `meanwhile` run once just before the first batch: a request that lands between lookup and takeover.
  const racing = (meanwhile: () => Promise<unknown>) => {
    let done = false;
    return new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") return async (s: D1PreparedStatement[]) => {
          if (!done) { done = true; await meanwhile(); }
          return target.batch(s);
        };
        const v = Reflect.get(target, key);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
  const holder = async (inboxId: string) => (await env.DB.prepare("SELECT assigned_token FROM inboxes WHERE id = ?").bind(inboxId).first<string>("assigned_token"));
  const revoked = async (id: string) => (await env.DB.prepare("SELECT revoked_at IS NOT NULL AS r FROM tokens WHERE id = ?").bind(id).first<number>("r"));

  it("does nothing, and authenticates no one, if the replacement was revoked meanwhile", async () => {
    const a = await migratedAccount();
    const secret = await replacement(a, "tok_rep1");
    const db = racing(() => env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = 'tok_rep1'").bind(new Date().toISOString()).run());
    expect((await authenticate(db, `Bearer ${secret}`)).kind).toBe("invalid");
    expect(await holder(a.inboxId)).toBe(a.tokenId);
    expect(await revoked(a.tokenId)).toBe(0);
  });

  it("lets only one of two replacements win", async () => {
    const a = await migratedAccount();
    const first = await replacement(a, "tok_rep1");
    const second = await replacement(a, "tok_rep2");
    const db = racing(() => authenticate(env.DB, `Bearer ${first}`));
    expect((await authenticate(db, `Bearer ${second}`)).kind).toBe("invalid");
    expect(await holder(a.inboxId)).toBe("tok_rep1");
    expect([await revoked(a.tokenId), await revoked("tok_rep1"), await revoked("tok_rep2")]).toEqual([1, 0, 1]);
  });

  it("is the same for two first requests with the same replacement", async () => {
    const a = await migratedAccount();
    const secret = await replacement(a, "tok_rep1");
    const db = racing(() => authenticate(env.DB, `Bearer ${secret}`));
    expect((await authenticate(db, `Bearer ${secret}`)).kind).toBe("agent");
    expect(await holder(a.inboxId)).toBe("tok_rep1");
  });
});
