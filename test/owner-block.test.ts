// test/owner-block.test.ts — what the Worker does with an owner an operator blocked (tier 'blocked', set by
// scripts/block-owner.mjs): its key and tokens stop at once, and it can't sign in, verify or approve agents again.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { runRetention } from "../src/retention";
import { call, signup } from "./helpers";
import { approve, linkPath, page, start, goPath } from "./start-helpers";

const EMAIL = "owner@example.com";
const block = () => env.DB.prepare("UPDATE owners SET tier = 'blocked', blocked_at = ? WHERE email = ?").bind(new Date().toISOString(), EMAIL).run();

describe("a blocked owner", () => {
  it("can no longer use its owner key or any agent token, even ones not yet revoked", async () => {
    const { owner_key, agent_token } = await signup(EMAIL);
    expect((await call("GET", "/v2/tokens", { token: owner_key })).status).toBe(200);
    expect((await call("GET", "/v2/inboxes", { token: agent_token })).status).toBe(200);
    await block();
    for (const [method, path, token] of [
      ["GET", "/v2/tokens", owner_key],
      ["GET", "/v2/audit", owner_key],
      ["GET", "/v2/inboxes", agent_token],
      ["POST", "/v2/inboxes", agent_token],
      ["GET", "/v2/me", agent_token],
    ] as const) {
      const r = await call(method, path, { token, body: method === "POST" ? { for: "github.com" } : undefined });
      expect(r.status, `${method} ${path}`).toBe(401);
      expect(r.json.error).toBe("unauthorized");
    }
  });

  it("is sent no sign-in code, and the same answer as anyone else", async () => {
    await signup(EMAIL);
    await block();
    memoryOutbox.length = 0;
    const other = await call("POST", "/v2/owners", { body: { email: "someone-new@example.com" } });
    const r = await call("POST", "/v2/owners", { body: { email: EMAIL } });
    expect(r.status).toBe(other.status);
    expect(r.json).toEqual(other.json);
    const rec = await call("POST", "/v2/owners/recover", { body: { email: EMAIL } });
    expect(rec.status).toBe(202);
    expect(memoryOutbox.filter((m) => m.to === EMAIL)).toEqual([]);
  });

  it("can't verify with a code issued before the block, and keeps its key hash", async () => {
    await signup(EMAIL);
    memoryOutbox.length = 0;
    await call("POST", "/v2/owners/recover", { body: { email: EMAIL } });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
    const before = await env.DB.prepare("SELECT owner_key_hash FROM owners WHERE email = ?").bind(EMAIL).first<string>("owner_key_hash");
    await block();
    const r = await call("POST", "/v2/owners/verify", { body: { email: EMAIL, code } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_code");
    expect(r.json.owner_key).toBeUndefined();
    expect(await env.DB.prepare("SELECT owner_key_hash FROM owners WHERE email = ?").bind(EMAIL).first<string>("owner_key_hash")).toBe(before);
  });

  it("is sent no approval link from /go, and its email can't approve a new agent", async () => {
    await signup(EMAIL);
    await block();
    memoryOutbox.length = 0;
    const s = await start();
    const sent = await page("POST", goPath(s.json.verify_url), { confirm_code: s.json.user_code, email: EMAIL });
    expect(sent.status).toBe(200);
    expect(memoryOutbox.filter((m) => m.to === EMAIL)).toEqual([]);
    const tier = await env.DB.prepare("SELECT tier FROM owners WHERE email = ?").bind(EMAIL).first<string>("tier");
    expect(tier).toBe("blocked");
  });

  it("can't approve an agent with a link sent before the block", async () => {
    await signup(EMAIL);
    memoryOutbox.length = 0;
    const s = await start();
    await page("POST", goPath(s.json.verify_url), { confirm_code: s.json.user_code, email: EMAIL });
    const link = linkPath(EMAIL);
    await block();
    const r = await approve(link, {}, { confirm_code: s.json.user_code });
    expect(r.status).toBe(403);
    expect(r.text).toMatch(/blocked/i);
    const session = await env.DB.prepare("SELECT status FROM start_sessions").first<string>("status");
    expect(session).toBe("pending");
    // The session's agent stays unclaimed: it was not added to the blocked account.
    const owners = await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens t JOIN owners o ON o.id = t.owner_id WHERE o.tier = 'blocked'").first<number>("n");
    expect(owners).toBe(1); // only the blocked owner's own default token
  });

  it("is refused as unauthorized even when it was unclaimed and its unclaimed expiry was left in place", async () => {
    const s = await start();
    const token = s.json.demo.agent_token as string;
    expect((await call("GET", "/v2/inboxes", { token })).status).toBe(200);
    await env.DB.prepare("UPDATE owners SET tier = 'blocked' WHERE tier = 'unclaimed'").run();
    const used = await env.DB.prepare("SELECT last_used_at FROM tokens WHERE owner_id IN (SELECT id FROM owners WHERE tier = 'blocked')").first<string | null>("last_used_at");
    const r = await call("GET", "/v2/inboxes", { token });
    expect([r.status, r.json.error]).toEqual([401, "unauthorized"]);
    expect(await env.DB.prepare("SELECT last_used_at FROM tokens WHERE owner_id IN (SELECT id FROM owners WHERE tier = 'blocked')").first<string | null>("last_used_at")).toBe(used);
  });
});

describe("the admin log", () => {
  const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
  const adminRow = (ownerId: string) =>
    env.DB.prepare("INSERT INTO admin_log (ts, action, owner_id, target, detail_json) VALUES (?, 'admin.owner_blocked', ?, NULL, '{}')").bind(old, ownerId).run();

  it("is kept whatever the owner's audit retention, and never shown in the owner's /v2/audit", async () => {
    const { owner_key } = await signup(EMAIL);
    const ownerId = (await env.DB.prepare("SELECT id FROM owners WHERE email = ?").bind(EMAIL).first<string>("id"))!;
    await call("PATCH", "/v2/settings", { token: owner_key, body: { audit_retention_days: 1 } });
    await env.DB.prepare("INSERT INTO audit_log (ts, owner_id, action, result) VALUES (?, ?, 'token.created', 'ok')").bind(old, ownerId).run();
    await adminRow(ownerId);
    const audit = await call("GET", "/v2/audit", { token: owner_key });
    expect(audit.status).toBe(200);
    expect(audit.text).not.toContain("admin.");
    await runRetention(env);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE ts = ?").bind(old).first<number>("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_log").first<number>("n")).toBe(1);
  });

  it("outlives an unclaimed owner's removal, and takes only admin.* actions", async () => {
    await start();
    const ownerId = (await env.DB.prepare("SELECT id FROM owners WHERE tier = 'unclaimed'").first<string>("id"))!;
    await adminRow(ownerId);
    await env.DB.prepare("UPDATE owners SET unclaimed_expires_at = ?, created_at = ? WHERE id = ?").bind(old, old, ownerId).run();
    await runRetention(env);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owners WHERE id = ?").bind(ownerId).first<number>("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM admin_log").first<number>("n")).toBe(1);
    await expect(env.DB.prepare("INSERT INTO admin_log (ts, action) VALUES (?, 'token.created')").bind(old).run()).rejects.toThrow();
  });
});
