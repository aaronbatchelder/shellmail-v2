// test/app.test.ts
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createApp, isGuard, register } from "../src/api/app";
import { app } from "../src/api/router";
import { newSecret, sha256Hex } from "../src/lib/crypto";
import { ApiError } from "../src/lib/errors";
import { ROUTES } from "../src/policy";
import { call } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

it("serves /health through the router", async () => {
  const r = await call("GET", "/health");
  expect(r.status).toBe(200);
  expect(r.json).toMatchObject({ ok: true, status: "ok" });
});

it("returns a JSON 404 with a next step", async () => {
  const r = await call("GET", "/nope");
  expect(r.status).toBe(404);
  expect(r.json.error).toBe("not_found");
  expect(r.json.next_step).toBe("See the ShellMail v2 API docs.");
});

it("every registered route has a policy rule", () => {
  const registered = app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`);
  for (const key of registered) expect(ROUTES, key).toHaveProperty([key]);
});

it("puts the guard first on every registered route", () => {
  const first = new Map<string, Function>();
  for (const r of app.routes) {
    const key = `${r.method} ${r.path}`;
    if (!first.has(key)) first.set(key, r.handler);
  }
  expect(first.size).toBeGreaterThan(0);
  for (const [key, handler] of first) expect(isGuard(handler), key).toBe(true);
});

it("does not count an unguarded handler as a guard", () => {
  const t = createApp();
  t.get("/health", (c) => c.text("x"));
  expect(isGuard(t.routes[0].handler)).toBe(false);
});

it("does not audit anonymous health checks", async () => {
  await call("GET", "/health");
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>();
  expect(row?.n).toBe(0);
});

async function seed() {
  const ownerKey = newSecret("smo");
  const agentToken = newSecret("sma");
  await env.DB.prepare("INSERT INTO owners (id, email, owner_key_hash, created_at) VALUES ('own_1', 'o@example.com', ?, '2026-01-01')")
    .bind(await sha256Hex(ownerKey)).run();
  await env.DB.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) VALUES ('tok_1', 'own_1', ?, 'sandbox', '2026-01-01')")
    .bind(await sha256Hex(agentToken)).run();
  return { ownerKey, agentToken };
}

async function auditRows() {
  const r = await env.DB.prepare("SELECT owner_id, token_id, action, target, result FROM audit_log ORDER BY id").all();
  return r.results;
}

function testApp() {
  const t = createApp();
  register(t, "DELETE /v2/inboxes/:id", (c) => {
    const id = c.req.param("id");
    if (id === "missing") throw new ApiError(404, "inbox_not_found", "No such inbox.", "List your inboxes.");
    if (id === "boom") throw new Error("boom");
    if (id === "bad") return c.json({}, 400);
    return c.json({ ok: true });
  });
  return t;
}

const del = (id: string, token?: string) =>
  testApp().request(`/v2/inboxes/${id}`, { method: "DELETE", headers: token ? { Authorization: `Bearer ${token}` } : {} }, env);

it("refuses to register a route with no policy rule", () => {
  expect(() => register(createApp(), "GET /v2/secret", (c) => c.text("x"))).toThrow("No policy rule for GET /v2/secret");
});

it("writes one audit row for a successful authenticated call", async () => {
  const { agentToken } = await seed();
  expect((await del("in_1", agentToken)).status).toBe(200);
  expect(await auditRows()).toEqual([{ owner_id: "own_1", token_id: "tok_1", action: "DELETE /v2/inboxes/:id", target: "in_1", result: "ok" }]);
});

it("audits a refusal of a known owner without running the handler", async () => {
  const { ownerKey } = await seed();
  const wrong = await del("in_1", ownerKey);
  expect(wrong.status).toBe(403);
  expect(await wrong.json()).toMatchObject({ error: "wrong_credential" });
  expect(await auditRows()).toEqual([
    { owner_id: "own_1", token_id: null, action: "DELETE /v2/inboxes/:id", target: "in_1", result: "wrong_credential" },
  ]);
});

it("logs owner-less refusals instead of writing them to D1", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect((await del("in_2")).status).toBe(401);
  expect((await del("x".repeat(200), "sma_wrong")).status).toBe(401);
  expect(await auditRows()).toEqual([]);
  expect(warn.mock.calls.map(([label, json]) => [label, JSON.parse(json)])).toEqual(
    ["in_2", "x".repeat(64)].map((target) => [
      "refused",
      { ownerId: null, tokenId: null, action: "DELETE /v2/inboxes/:id", target, result: "unauthorized" },
    ]),
  );
});

it("does not fail the request when the audit write fails", async () => {
  const { ownerKey } = await seed();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  await env.DB.prepare("DROP TABLE audit_log").run();
  const t = createApp();
  register(t, "GET /v2/tokens", (c) => c.json({ ok: true }));
  const res = await t.request("/v2/tokens", { headers: { Authorization: `Bearer ${ownerKey}` } }, env);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(error).toHaveBeenCalledWith("audit_write_failed", expect.stringContaining("GET /v2/tokens"), expect.anything());
});

it("audits handler failures with their outcome", async () => {
  const { agentToken } = await seed();
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await del("missing", agentToken)).status).toBe(404);
  const boom = await del("boom", agentToken);
  expect(boom.status).toBe(500);
  expect(await boom.json()).toMatchObject({ error: "internal_error" });
  expect((await del("bad", agentToken)).status).toBe(400);
  expect((await auditRows()).map((r) => r.result)).toEqual(["inbox_not_found", "error", "400"]);
});
