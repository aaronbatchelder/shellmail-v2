// test/unclaimed.test.ts — the unclaimed tier (proposal 5.4-5.6; section 7 tests 11, 15, 17, 18).
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, register } from "../src/api/app";
import { ROUTES } from "../src/policy";
import { call } from "./helpers";
import { start } from "./start-helpers";

afterEach(() => vi.restoreAllMocks());

describe("claim_required", () => {
  it("refuses POST /v2/inboxes to an unclaimed token, naming the session's verify_url", async () => {
    const s = (await start()).json;
    const r = await call("POST", "/v2/inboxes", { token: s.demo.agent_token, body: { for: "acme.com" } });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ error: "claim_required", verify_url: s.verify_url });
    expect(r.json.next_step).toBe(`Give your human, and no one else, ${s.verify_url} and your user_code: the page asks them to type the code to approve this agent. After that this same token works here; no new token is issued.`);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes").first<number>("n")).toBe(1); // only the demo
    // The refusal is audited on the unclaimed owner, like any refusal of a known agent.
    const row = await env.DB.prepare("SELECT action, result FROM audit_log").first();
    expect(row).toEqual({ action: "POST /v2/inboxes", result: "claim_required" });
  });

  it("keeps a newly declared agent route closed to unclaimed tokens unless it says otherwise", async () => {
    const s = (await start()).json;
    const key = "GET /v2/stage-a-meta-test";
    (ROUTES as Record<string, unknown>)[key] = { auth: "agent", minProfile: "sandbox" };
    try {
      const t = createApp();
      register(t, key, (c) => c.json({ ok: true }));
      const res = await t.request("/v2/stage-a-meta-test", { headers: { Authorization: `Bearer ${s.demo.agent_token}` } }, env);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "claim_required" });
    } finally {
      delete (ROUTES as Record<string, unknown>)[key];
    }
  });
});

describe("retention of unclaimed owners and sessions", () => {
  const HOUR = 3_600_000;
  const count = async (sql: string, ...args: unknown[]) =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...args).first<{ n: number }>())!.n;
  // Moves every session and unclaimed owner's clock 73 hours back.
  const age = async () => {
    const past = new Date(Date.now() - HOUR).toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(past),
      env.DB.prepare("UPDATE owners SET unclaimed_expires_at = ? WHERE tier = 'unclaimed'").bind(past),
      env.DB.prepare("UPDATE inboxes SET expires_at = ? WHERE owner_id IN (SELECT id FROM owners WHERE tier = 'unclaimed')").bind(past),
    ]);
  };
  const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {});

  it("72 h on, removes the unclaimed owner with its token, inbox, mail, audit rows, link and session; verified owners stay", async () => {
    quiet();
    const { signup, deliver, pass } = await import("./helpers");
    const { page, goPath } = await import("./start-helpers");
    const { runRetention } = await import("../src/retention");
    const { owner_key, agent_token } = await signup("kept@example.com");
    const keptInbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { any_sender: true } })).json;
    const s = (await start()).json;
    await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "h@example.com" });
    await deliver({ from: `demo@${env.DOMAIN}`, to: s.demo.address, subject: "Code", text: "Your verification code is 482913", auth: pass(env.DOMAIN) });
    await call("POST", "/v2/inboxes", { token: s.demo.agent_token, body: { any_sender: true } }); // an audited refusal
    expect(await count("audit_log WHERE owner_id = (SELECT id FROM owners WHERE tier = 'unclaimed')")).toBeGreaterThan(0);
    await age();

    const summary = await runRetention(env);
    expect(summary).toMatchObject({ unclaimed_purged: 1, sessions_deleted: 1 });
    expect(await count("owners WHERE tier = 'unclaimed'")).toBe(0);
    expect(await count("tokens")).toBe(1);
    expect(await count("inboxes")).toBe(1);
    expect(await count("messages")).toBe(0);
    expect(await count("start_sessions")).toBe(0);
    expect(await count("owner_codes WHERE purpose = 'link'")).toBe(0);
    expect(await count("audit_log WHERE owner_id NOT IN (SELECT id FROM owners WHERE id <> 'own_detached')")).toBe(0);
    // The verified owner is untouched.
    expect((await call("GET", "/v2/owner/inboxes", { token: owner_key })).json.inboxes.map((i: any) => i.inbox_id)).toEqual([keptInbox.inbox_id]);
    expect((await call("GET", "/v2/inboxes", { token: s.demo.agent_token })).status).toBe(401);
    expect((await call("POST", "/v2/start/poll", { body: { session_secret: s.session_secret } })).json.error).toBe("session_expired");
    expect(await runRetention(env)).toMatchObject({ unclaimed_purged: 0, sessions_deleted: 0 });
  });

  // An agent that started without a demo gets its token only from poll: an approval must not be lost
  // because the agent polled after the session's 72 hours.
  it("leaves unexpired sessions and approved owners alone, and keeps an approved session for poll 7 days after approval", async () => {
    quiet();
    const { runRetention } = await import("../src/retention");
    const { approve, poll, startAndLink } = await import("./start-helpers");
    const fresh = (await start({}, { ip: "203.0.113.1" })).json;
    const a = await startAndLink("approved@example.com", { demo: false });
    await approve(a.link, {}, { confirm_code: a.code });
    expect(await runRetention(env)).toMatchObject({ unclaimed_purged: 0, sessions_deleted: 0 });
    expect(await count("start_sessions")).toBe(2);
    // Past its 72 hours, approved 6 days ago: still there, and poll still hands over the token.
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    await env.DB.prepare("UPDATE start_sessions SET expires_at = ?, approved_at = ? WHERE status = 'approved'").bind(ago(1000), ago(6 * 24 * HOUR)).run();
    expect(await runRetention(env)).toMatchObject({ unclaimed_purged: 0, sessions_deleted: 0 });
    const late = await poll(a.session.session_secret);
    expect(late.json).toMatchObject({ status: "approved", agent_token: expect.stringMatching(/^sma_/) });
    expect((await call("GET", "/v2/me", { token: late.json.agent_token })).json.status).toBe("approved");
    // Seven days after approval it goes.
    await env.DB.prepare("UPDATE start_sessions SET approved_at = ? WHERE status = 'approved'").bind(ago(7 * 24 * HOUR + 1000)).run();
    expect(await runRetention(env)).toMatchObject({ unclaimed_purged: 0, sessions_deleted: 1 });
    expect((await poll(a.session.session_secret)).json.error).toBe("session_expired");
    expect((await call("GET", "/v2/inboxes", { token: late.json.agent_token })).status).toBe(200);
    expect(await count("owners WHERE email = 'approved@example.com' AND tier = 'verified'")).toBe(1);
    expect((await call("GET", "/v2/inboxes", { token: fresh.demo.agent_token })).status).toBe(200);
  });

  it("purges a denied session's owner on the next run (test 11)", async () => {
    quiet();
    const { runRetention } = await import("../src/retention");
    const { deny, startAndLink } = await import("./start-helpers");
    const d = await startAndLink("h@example.com");
    await deny(d.link);
    expect((await call("GET", "/v2/inboxes", { token: d.session.demo.agent_token })).status).toBe(401);
    expect(await runRetention(env)).toMatchObject({ unclaimed_purged: 1 });
    expect(await count("owners WHERE id <> 'own_detached'")).toBe(0);
    expect(await count("inboxes")).toBe(0);
  });

  it("counts a session that expired unapproved once, whether poll or retention saw it first", async () => {
    quiet();
    const { runRetention } = await import("../src/retention");
    const { captureMetrics } = await import("./metrics-helpers");
    const m = captureMetrics();
    const polled = (await start({}, { ip: "203.0.113.1" })).json;
    await start({}, { ip: "203.0.113.2" });
    await age();
    await call("POST", "/v2/start/poll", { body: { session_secret: polled.session_secret } });
    await runRetention(env);
    await runRetention(env);
    expect(m.of("start_funnel").filter(([step]) => step === "expired_unapproved")).toHaveLength(2);
  });

  it("purges at most RETENTION_MAX_INBOXES unclaimed owners a run", async () => {
    quiet();
    const { runRetention } = await import("../src/retention");
    for (let i = 1; i <= 3; i++) await start({}, { ip: `203.0.113.${i}` });
    await age();
    expect(await runRetention({ ...env, RETENTION_MAX_INBOXES: "2" })).toMatchObject({ unclaimed_purged: 2 });
    expect(await runRetention({ ...env, RETENTION_MAX_INBOXES: "2" })).toMatchObject({ unclaimed_purged: 1 });
  });
});
