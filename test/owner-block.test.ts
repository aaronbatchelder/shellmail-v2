// test/owner-block.test.ts — what the Worker does with an owner an operator blocked (tier 'blocked', set by
// scripts/block-owner.mjs): its key and tokens stop at once, and it can't sign in, verify or approve agents again.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { memoryOutbox } from "../src/mailer";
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
    const sent = await page("POST", goPath(s.json.verify_url), { email: EMAIL });
    expect(sent.status).toBe(200);
    expect(memoryOutbox.filter((m) => m.to === EMAIL)).toEqual([]);
    const tier = await env.DB.prepare("SELECT tier FROM owners WHERE email = ?").bind(EMAIL).first<string>("tier");
    expect(tier).toBe("blocked");
  });

  it("can't approve an agent with a link sent before the block", async () => {
    await signup(EMAIL);
    memoryOutbox.length = 0;
    const s = await start();
    await page("POST", goPath(s.json.verify_url), { email: EMAIL });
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
