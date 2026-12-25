// test/owner-admin.test.ts
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../src/lib/crypto";
import { memoryOutbox } from "../src/mailer";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings";
import { call, signup } from "./helpers";

describe("tokens", () => {
  it("creates, lists and revokes sandbox tokens", async () => {
    const { owner_key } = await signup();
    const made = await call("POST", "/v2/tokens", { token: owner_key, body: { label: "qa-bot" } });
    expect(made.status).toBe(201);
    expect(made.json.token).toMatch(/^sma_/);
    expect(made.json.profile).toBe("sandbox");

    const list = await call("GET", "/v2/tokens", { token: owner_key });
    expect(list.json.tokens.map((t: any) => t.label).sort()).toEqual(["default", "qa-bot"]);
    expect(JSON.stringify(list.json)).not.toContain(made.json.token);

    const del = await call("DELETE", `/v2/tokens/${made.json.id}`, { token: owner_key });
    expect(del.status).toBe(200);
    // TODO Task 11 Step 5: GET /v2/inboxes does not exist yet; change back to toBe(401).
    expect((await call("GET", "/v2/inboxes", { token: made.json.token })).status).not.toBe(200);
    // Proves revocation today, on a route that exists: a live agent token would get 403 here, not 401.
    expect((await call("GET", "/v2/tokens", { token: made.json.token })).status).toBe(401);
  });

  it("refuses profiles that are not available yet", async () => {
    const { owner_key } = await signup();
    const r = await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full" } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("profile_unavailable");
  });

  it("agent tokens cannot manage tokens", async () => {
    const { agent_token } = await signup();
    const r = await call("POST", "/v2/tokens", { token: agent_token, body: {} });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("wrong_credential");
  });

  it("recovery revokes the old owner key", async () => {
    const first = await signup("rec2@example.com");
    memoryOutbox.length = 0;
    await call("POST", "/v2/owners/recover", { body: { email: "rec2@example.com" } });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
    const done = await call("POST", "/v2/owners/verify", { body: { email: "rec2@example.com", code } });
    expect((await call("GET", "/v2/tokens", { token: first.owner_key })).status).toBe(401);
    expect((await call("GET", "/v2/tokens", { token: done.json.owner_key })).status).toBe(200);
  });
});

describe("settings", () => {
  it("updates and validates settings", async () => {
    const { owner_key } = await signup();
    const ok = await call("PUT", "/v2/settings", { token: owner_key, body: { default_ttl: "2h", discard_bodies: true } });
    expect(ok.status).toBe(200);
    expect(ok.json.settings).toMatchObject({ default_ttl: "2h", max_ttl: "30d", discard_bodies: true });

    const bad = await call("PUT", "/v2/settings", { token: owner_key, body: { default_ttl: "60d" } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("invalid_setting");
  });
});

describe("audit", () => {
  it("records authenticated calls and refusals, newest first", async () => {
    const { owner_key, agent_token } = await signup();
    await call("POST", "/v2/tokens", { token: agent_token, body: {} });
    const r = await call("GET", "/v2/audit", { token: owner_key });
    expect(r.status).toBe(200);
    const actions = r.json.entries.map((e: any) => `${e.action}:${e.result}`);
    expect(actions).toContain("POST /v2/tokens:wrong_credential");
    expect(actions).toContain("owner.signup:ok");
  });
});

describe("owner isolation", () => {
  it("never shows or changes another owner's rows", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    const made = await call("POST", "/v2/tokens", { token: a.owner_key, body: { label: "a-only" } });

    const list = await call("GET", "/v2/tokens", { token: b.owner_key });
    expect(list.json.tokens.map((t: any) => t.label)).toEqual(["default"]);

    const del = await call("DELETE", `/v2/tokens/${made.json.id}`, { token: b.owner_key });
    expect(del.status).toBe(404);
    // Still live: 403 (wrong credential), not 401.
    expect((await call("GET", "/v2/tokens", { token: made.json.token })).status).toBe(403);

    await call("PUT", "/v2/settings", { token: b.owner_key, body: { discard_bodies: true } });
    const mine = await call("PUT", "/v2/settings", { token: a.owner_key, body: {} });
    expect(mine.json.settings.discard_bodies).toBe(false);

    const audit = await call("GET", "/v2/audit?limit=500", { token: b.owner_key });
    // B sees none of A's calls (B's own refused DELETE does name the id B sent).
    expect(audit.json.entries.filter((e: any) => e.action === "POST /v2/tokens")).toEqual([]);
    const aAudit = await call("GET", "/v2/audit?limit=500", { token: a.owner_key });
    expect(aAudit.json.entries.filter((e: any) => e.action === "DELETE /v2/tokens/:id")).toEqual([]);
  });
});

describe("token list output", () => {
  it("contains no secrets or hashes", async () => {
    const { owner_key, agent_token } = await signup();
    const list = await call("GET", "/v2/tokens", { token: owner_key });
    expect(Object.keys(list.json.tokens[0]).sort()).toEqual(["created_at", "id", "label", "last_used_at", "profile", "revoked_at"]);
    expect(list.text).not.toContain(agent_token);
    expect(list.text).not.toContain(await sha256Hex(agent_token));
  });
});

describe("audit limit", () => {
  it("returns newest first and copes with odd limit values", async () => {
    const { owner_key } = await signup();
    await call("GET", "/v2/tokens", { token: owner_key });
    const one = await call("GET", "/v2/audit?limit=1", { token: owner_key });
    expect(one.json.entries.map((e: any) => e.action)).toEqual(["GET /v2/tokens"]);
    for (const limit of ["1.5", "-3", "abc", "Infinity"]) {
      expect((await call("GET", `/v2/audit?limit=${limit}`, { token: owner_key })).status, limit).toBe(200);
    }
  });
});

describe("mergeSettings", () => {
  const merge = (patch: Record<string, unknown>) => mergeSettings({ ...DEFAULT_SETTINGS }, patch);

  it("rejects a default_ttl longer than max_ttl, whichever side changed", () => {
    expect(() => merge({ default_ttl: "31d" })).toThrow(/default_ttl/);
    expect(() => merge({ max_ttl: "1h" })).toThrow(/default_ttl/);
  });

  it("accepts equal TTLs and raising both at once", () => {
    expect(merge({ default_ttl: "30d" }).default_ttl).toBe("30d");
    expect(merge({ default_ttl: "40d", max_ttl: "60d" })).toMatchObject({ default_ttl: "40d", max_ttl: "60d" });
  });

  it("bounds audit_retention_days to whole numbers from 1 to 3650", () => {
    expect(merge({ audit_retention_days: 1 }).audit_retention_days).toBe(1);
    expect(merge({ audit_retention_days: 3650 }).audit_retention_days).toBe(3650);
    for (const v of [0, -1, 3651, 1.5, "30", null, NaN]) {
      expect(() => merge({ audit_retention_days: v }), String(v)).toThrow(/audit_retention_days/);
    }
  });

  it("rejects unknown keys, including __proto__", () => {
    expect(() => merge({ nope: 1 })).toThrow(/nope: unknown setting/);
    expect(() => merge(JSON.parse('{"__proto__": {"allow_keep": false}}'))).toThrow(/unknown setting/);
  });

  it("does not modify the current settings when the patch is rejected", () => {
    const current = { ...DEFAULT_SETTINGS };
    expect(() => mergeSettings(current, { discard_bodies: true, nope: 1 })).toThrow();
    expect(current).toEqual(DEFAULT_SETTINGS);
  });
});

describe("audit detail", () => {
  it("records which token was created and which settings changed", async () => {
    const { owner_key } = await signup("trace@example.com");
    const made = await call("POST", "/v2/tokens", { token: owner_key, body: { label: "x" } });
    await call("PUT", "/v2/settings", { token: owner_key, body: { discard_bodies: true } });
    const entries = (await call("GET", "/v2/audit", { token: owner_key })).json.entries;
    expect(entries.find((e: any) => e.action === "POST /v2/tokens").target).toBe(made.json.id);
    expect(JSON.parse(entries.find((e: any) => e.action === "PUT /v2/settings").detail_json)).toEqual({ changed: ["discard_bodies"] });
  });

  it("names max_ttl when only max_ttl is too short", async () => {
    const { owner_key } = await signup("ttl@example.com");
    const r = await call("PUT", "/v2/settings", { token: owner_key, body: { max_ttl: "1h" } });
    expect(r.json.field).toBe("max_ttl");
  });
});
