// test/review-regressions.test.ts — the adversarial review's proofs of concept, ported. Each must now fail
// to exploit.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";
import { approve, goPath, linkPath, page, poll, start } from "./start-helpers";

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => vi.restoreAllMocks());

describe("I-1: approval can't be redirected to another account unseen", () => {
  it("P1: a second email for the same code is refused, and the agent learns who approved", async () => {
    const s = (await start({ client: "mcp/2.0.1" }, { ip: "203.0.113.5" })).json;
    const go = goPath(s.verify_url);
    expect((await page("POST", go, { email: "victim@example.com" }, { ip: "203.0.113.5" })).status).toBe(200);
    const victimLink = linkPath("victim@example.com");
    const attacker = await page("POST", go, { email: "attacker@evil.com" }, { ip: "198.51.100.9" });
    expect(attacker.status).toBe(409);
    expect(attacker.text).toContain("already sent");
    expect(memoryOutbox.map((m) => m.to)).toEqual(["victim@example.com"]);
    expect((await page("GET", victimLink)).status).toBe(200);
    // The same email may ask again (a lost mail).
    expect((await page("POST", go, { email: "victim@example.com" }, { ip: "203.0.113.5" })).status).toBe(200);
    expect((await approve(linkPath("victim@example.com"))).status).toBe(200);
    const p = await poll(s.session_secret);
    expect(p.json).toMatchObject({ status: "approved", approved_by: "v•••@example.com" });
    expect(p.json.message).toContain("v•••@example.com");
  });

  it("throttles unknown codes and links globally, reporting it once", async () => {
    const { report } = await import("../src/sentry");
    const message = vi.spyOn(report, "message").mockImplementation(() => {});
    const m = captureMetrics();
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO rate_events (key, ts) SELECT 'go-miss-global', ? FROM n")
      .bind(new Date().toISOString()).run();
    const r = await page("GET", "/go/BBBB-BBBB", {}, { ip: "203.0.113.50" });
    expect(r.status).toBe(503);
    expect((await page("GET", `/go/link/${"a".repeat(32)}`, {}, { ip: "198.51.100.50" })).status).toBe(503);
    expect(message.mock.calls).toEqual([["go_miss_flood"]]);
    expect(m.of("go_abuse")).toEqual([["miss_flood"], ["miss_flood"]]);
  });
});

describe("I-2: the agent can't approve itself", () => {
  const TURNSTILE_ON = { TURNSTILE_SITE_KEY: "0x4AAAAAAA-site", TURNSTILE_SECRET: "0x4AAAAAAA-secret" };
  const cookieOf = (headers: Headers) => /__Host-shellmail_go=([a-z2-7]+)/.exec(headers.get("Set-Cookie") ?? "")?.[1];

  it("P2: the agent's email is never prefilled, and a link approved from another client needs Turnstile", async () => {
    const { turnstile } = await import("../src/turnstile");
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const s = (await start({ email: "bot-mailbox@agentmail.to" })).json;
    const go = goPath(s.verify_url);
    const form = await page("GET", go, {}, { env: TURNSTILE_ON });
    expect(form.text).not.toContain("bot-mailbox@agentmail.to");
    expect(form.text).toContain('value=""');
    expect(await env.DB.prepare("SELECT email FROM start_sessions").first<string | null>("email")).toBeNull();
    // Suppose the human typed the agent's mailbox anyway.
    expect((await page("POST", go, { email: "bot-mailbox@agentmail.to", "cf-turnstile-response": "t" }, { env: TURNSTILE_ON })).status).toBe(200);
    // The agent reads that mailbox and posts approve with curl: no cookie, and it can't pass Turnstile.
    verify.mockResolvedValue(false);
    const link = linkPath("bot-mailbox@agentmail.to");
    const shown = await page("GET", link, {}, { env: TURNSTILE_ON });
    expect(shown.text).toContain('data-action="go-approve"');
    const r = await page("POST", link, { action: "approve" }, { env: TURNSTILE_ON });
    expect(r.status).toBe(403);
    expect(r.text).not.toMatch(/smo_/);
    expect((await poll(s.session_secret)).json.status).toBe("pending");
  });

  it("the browser that asked for the link approves without another check", async () => {
    const { turnstile } = await import("../src/turnstile");
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const s = (await start()).json;
    const sent = await page("POST", goPath(s.verify_url), { email: "h@example.com", "cf-turnstile-response": "t" }, { env: TURNSTILE_ON });
    const setCookie = sent.headers.get("Set-Cookie")!;
    expect(setCookie).toMatch(/^__Host-shellmail_go=[a-z2-7]{32};/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(setCookie).toContain(attr);
    const cookie = `__Host-shellmail_go=${cookieOf(sent.headers)}`;
    verify.mockClear();
    const link = linkPath("h@example.com");
    expect((await page("GET", link, {}, { env: TURNSTILE_ON, headers: { Cookie: cookie } })).text).not.toContain("cf-turnstile");
    const r = await page("POST", link, { action: "approve" }, { env: TURNSTILE_ON, headers: { Cookie: cookie } });
    expect(r.status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    // The session stores only a hash of the cookie.
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM start_sessions").first())).not.toContain(cookieOf(sent.headers));
  });

  it("another device approves after passing Turnstile on the approve page (M-3: a scanner can't)", async () => {
    const { turnstile } = await import("../src/turnstile");
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const s = (await start()).json;
    await page("POST", goPath(s.verify_url), { email: "h@example.com", "cf-turnstile-response": "t" }, { env: TURNSTILE_ON });
    const link = linkPath("h@example.com");
    const wrong = { Cookie: "__Host-shellmail_go=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
    verify.mockResolvedValueOnce(false);
    expect((await page("POST", link, { action: "deny" }, { env: TURNSTILE_ON, headers: wrong })).status).toBe(403);
    const r = await page("POST", link, { action: "approve", "cf-turnstile-response": "phone" }, { env: TURNSTILE_ON, headers: wrong });
    expect(r.status).toBe(200);
    expect(verify.mock.calls.at(-1)![1]).toBe("phone");
  });
});

describe("I-3: the demo can't spend the owner-mail budget", () => {
  it("P3: 80 demo sends leave signup working", async () => {
    for (let i = 0; i < 80; i++) {
      const s = (await start({}, { ip: `10.${i}.0.1` })).json;
      expect((await call("POST", "/v2/demo/send", { token: s.demo.agent_token })).status).toBe(202);
    }
    expect(memoryOutbox).toHaveLength(0);
    const r = await call("POST", "/v2/owners", { body: { email: "realuser@example.com" } });
    expect(r.status).toBe(202);
  });
});
