// test/owner-admin.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/lib/crypto";
import { memoryOutbox } from "../src/mailer";
import { DEFAULT_SETTINGS, mergeSettings } from "../src/settings";
import { call, deliver, pass, signup, inboxBody } from "./helpers";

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
    expect((await call("GET", "/v2/inboxes", { token: made.json.token })).status).toBe(401);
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

describe("concurrent settings updates", () => {
  it("keeps every field when updates of different fields race", async () => {
    const { owner_key } = await signup("race@example.com");
    const results = await Promise.all(
      [{ allow_keep: false }, { discard_bodies: true }, { audit_retention_days: 7 }].map((body) => call("PUT", "/v2/settings", { token: owner_key, body })),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const row = await env.DB.prepare("SELECT settings_json FROM owners WHERE id <> 'own_detached'").first<{ settings_json: string }>();
    expect(JSON.parse(row!.settings_json)).toMatchObject({ allow_keep: false, discard_bodies: true, audit_retention_days: 7 });
  });
});

it("answers 404 for a settings update when the owner row is gone", async () => {
  const { owner_key } = await signup("gone@example.com");
  const prepare = env.DB.prepare.bind(env.DB);
  const spy = vi.spyOn(env.DB, "prepare").mockImplementation((sql) =>
    sql.startsWith("SELECT settings_json FROM owners") ? ({ bind: () => ({ first: async () => null }) } as unknown as D1PreparedStatement) : prepare(sql),
  );
  const r = await call("PUT", "/v2/settings", { token: owner_key, body: { allow_keep: false } });
  spy.mockRestore();
  expect([r.status, r.json.error]).toEqual([404, "not_found"]);
});

// These tests are not about the per-site cap: more any_sender inboxes than it allows.
const newInbox = async (token: string, body: object = {}) =>
  (await call("POST", "/v2/inboxes", { token, body: inboxBody(body), env: { SITE_INBOX_CAP: "50" } })).json;
const expiry = async (id: string) =>
  (await env.DB.prepare("SELECT expires_at FROM inboxes WHERE id = ?").bind(id).first<{ expires_at: string | null }>())!.expires_at;
const WEEK = 7 * 24 * 3_600_000;

describe("owner inboxes", () => {
  it("lists the owner's live inboxes, newest first, with token ids and message counts", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    const first = await newInbox(a.agent_token);
    const second = await newInbox(a.agent_token, { keep: true });
    const expired = await newInbox(a.agent_token);
    const deleted = await newInbox(a.agent_token);
    await newInbox(b.agent_token);
    await env.DB.prepare("UPDATE inboxes SET created_at = '2026-01-01' WHERE id = ?").bind(first.inbox_id).run();
    await env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01' WHERE id = ?").bind(expired.inbox_id).run();
    await call("DELETE", `/v2/inboxes/${deleted.inbox_id}`, { token: a.agent_token });
    for (let i = 0; i < 2; i++) await deliver({ from: "a@acme.com", to: first.address, subject: "secret subject", text: "hi", auth: pass("acme.com") });

    const r = await call("GET", "/v2/owner/inboxes", { token: a.owner_key });
    expect(r.status).toBe(200);
    const tokenId = (await call("GET", "/v2/tokens", { token: a.owner_key })).json.tokens[0].id;
    expect(r.json.inboxes).toEqual([
      { inbox_id: second.inbox_id, address: second.address, created_at: second.created_at, expires_at: null, keep: true, created_by_token: tokenId, assigned_token: null, message_count: 0, message_count_capped: false, held_count: 0, held: [] },
      { inbox_id: first.inbox_id, address: first.address, created_at: "2026-01-01", expires_at: first.expires_at, keep: false, created_by_token: tokenId, assigned_token: null, message_count: 2, message_count_capped: false, held_count: 0, held: [] },
    ]);
    expect(r.text).not.toContain("secret subject");
  });

  it.each([
    [2000, 2000, false],
    [2001, 2001, true],
    [2500, 2001, true],
  ])("counts at most 2,001 messages per inbox (%i held)", async (held, count, capped) => {
    const { owner_key, agent_token } = await signup();
    const inbox = await newInbox(agent_token);
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${held}) ` +
        "INSERT INTO messages (id, inbox_id, received_at) SELECT 'em_' || i, ?, '2026-01-01' FROM n",
    ).bind(inbox.inbox_id).run();
    const [listed] = (await call("GET", "/v2/owner/inboxes", { token: owner_key })).json.inboxes;
    expect(listed).toMatchObject({ message_count: count, message_count_capped: capped });
  });

  it("returns at most 500", async () => {
    const { owner_key } = await signup();
    const owner = (await env.DB.prepare("SELECT id FROM owners WHERE id <> 'own_detached'").first<{ id: string }>())!.id;
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501) " +
        "INSERT INTO inboxes (id, owner_id, address, created_at) SELECT 'ibx_' || i, ?, i || '@shellmail.test', '2026-01-01' FROM n",
    ).bind(owner).run();
    expect((await call("GET", "/v2/owner/inboxes", { token: owner_key })).json.inboxes).toHaveLength(500);
  });

  it("deletes the owner's inbox and its mail, and audits list and delete", async () => {
    const { owner_key, agent_token } = await signup();
    const inbox = await newInbox(agent_token, { keep: true });
    await deliver({ from: "a@acme.com", to: inbox.address, subject: "s", text: "hi" });
    await call("GET", "/v2/owner/inboxes", { token: owner_key });

    const r = await call("DELETE", `/v2/owner/inboxes/${inbox.inbox_id}`, { token: owner_key });
    expect([r.status, r.json]).toEqual([200, { deleted: true }]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())!.n).toBe(0);
    expect((await env.MAIL.list()).objects).toEqual([]);
    expect((await call("DELETE", `/v2/owner/inboxes/${inbox.inbox_id}`, { token: owner_key })).status).toBe(404);

    const entries = (await call("GET", "/v2/audit", { token: owner_key })).json.entries;
    expect(entries).toContainEqual(expect.objectContaining({ action: "GET /v2/owner/inboxes", result: "ok" }));
    expect(entries).toContainEqual(expect.objectContaining({ action: "DELETE /v2/owner/inboxes/:id", target: inbox.inbox_id, result: "ok" }));
  });

  it("answers 404 for a malformed id without looking it up", async () => {
    const { owner_key } = await signup();
    // A row under such an id shows that the form is what refuses it.
    await env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, created_at) SELECT 'ibx_bad', id, 'bad@shellmail.test', '2026-01-01' FROM owners WHERE id <> 'own_detached'").run();
    const r = await call("DELETE", "/v2/owner/inboxes/ibx_bad", { token: owner_key });
    expect([r.status, r.json.error]).toEqual([404, "not_found"]);
  });

  it("answers 404 for another owner's inbox and leaves it alone", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    const inbox = await newInbox(a.agent_token);
    const r = await call("DELETE", `/v2/owner/inboxes/${inbox.inbox_id}`, { token: b.owner_key });
    expect([r.status, r.json.error]).toEqual([404, "not_found"]);
    expect((await call("GET", "/v2/owner/inboxes", { token: a.owner_key })).json.inboxes).toHaveLength(1);
  });
});

describe("revoking a token", () => {
  it("gives its keep inboxes seven days, says so and audits it", async () => {
    const { owner_key } = await signup();
    const spare = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json;
    const other = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json;
    const kept = await newInbox(spare.token, { keep: true });
    const temporary = await newInbox(spare.token, { ttl: "30d" });
    const shared = await newInbox(spare.token, { keep: true });
    const untouched = await newInbox(other.token, { keep: true });
    // A live token can still use this one, so it is not orphaned.
    await env.DB.prepare("UPDATE inboxes SET assigned_token = ? WHERE id = ?").bind(other.id, shared.inbox_id).run();

    const before = Date.now();
    const r = await call("DELETE", `/v2/tokens/${spare.id}`, { token: owner_key });
    const at = await expiry(kept.inbox_id);
    expect(Date.parse(at!)).toBeGreaterThanOrEqual(before + WEEK);
    expect(Date.parse(at!)).toBeLessThanOrEqual(Date.now() + WEEK);
    expect(r.json).toMatchObject({ revoked: true, kept_inboxes_expiring: 1, kept_inboxes_expire_at: at });
    expect(r.json.message).toMatch(/7 days/);
    expect(await expiry(temporary.inbox_id)).toBe(temporary.expires_at);
    expect(await expiry(shared.inbox_id)).toBeNull();
    expect(await expiry(untouched.inbox_id)).toBeNull();

    const entry = (await call("GET", "/v2/audit", { token: owner_key })).json.entries.find((e: any) => e.action === "DELETE /v2/tokens/:id");
    expect(JSON.parse(entry.detail_json)).toEqual({ kept_inboxes_expiring: 1, expires_at: at });
  });

  it("says nothing about inboxes when there are none to expire, and another owner changes none", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    const spare = (await call("POST", "/v2/tokens", { token: a.owner_key, body: {} })).json;
    const kept = await newInbox(spare.token, { keep: true });
    expect((await call("DELETE", `/v2/tokens/${spare.id}`, { token: b.owner_key })).status).toBe(404);
    expect(await expiry(kept.inbox_id)).toBeNull();
    const plain = (await call("POST", "/v2/tokens", { token: a.owner_key, body: {} })).json;
    expect((await call("DELETE", `/v2/tokens/${plain.id}`, { token: a.owner_key })).json).toEqual({ revoked: true, kept_inboxes_expiring: 0 });
  });
});
