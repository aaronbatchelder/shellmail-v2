// test/app.test.ts
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { createApp, register } from "../src/api/app";
import { app } from "../src/api/router";
import { newSecret, sha256Hex } from "../src/lib/crypto";
import { ApiError } from "../src/lib/errors";
import { ROUTES } from "../src/policy";
import { call } from "./helpers";

it("serves /health through the router", async () => {
  const r = await call("GET", "/health");
  expect(r.status).toBe(200);
  expect(r.json).toEqual({ ok: true });
});

it("returns a JSON 404 with a next step", async () => {
  const r = await call("GET", "/nope");
  expect(r.status).toBe(404);
  expect(r.json.error).toBe("not_found");
  expect(r.json.next_step).toBeTruthy();
});

it("every registered route has a policy rule", () => {
  const registered = app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`);
  for (const key of registered) expect(ROUTES, key).toHaveProperty([key]);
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

it("audits refusals without running the handler", async () => {
  const { ownerKey } = await seed();
  const wrong = await del("in_1", ownerKey);
  expect(wrong.status).toBe(403);
  expect(await wrong.json()).toMatchObject({ error: "wrong_credential" });
  expect((await del("in_2")).status).toBe(401);
  expect(await auditRows()).toEqual([
    { owner_id: "own_1", token_id: null, action: "DELETE /v2/inboxes/:id", target: "in_1", result: "wrong_credential" },
    { owner_id: null, token_id: null, action: "DELETE /v2/inboxes/:id", target: "in_2", result: "unauthorized" },
  ]);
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
