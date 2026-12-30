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
    // The agent is told to show its human the code and, once approved, who approved.
    expect(s.message).toContain("user_code");
    expect(s.message).toContain("approved_by");
    const go = goPath(s.verify_url);
    expect((await page("POST", go, { confirm_code: s.user_code, email: "victim@example.com" }, { ip: "203.0.113.5" })).status).toBe(200);
    const victimLink = linkPath("victim@example.com");
    const attacker = await page("POST", go, { confirm_code: s.user_code, email: "attacker@evil.com" }, { ip: "198.51.100.9" });
    expect(attacker.status).toBe(409);
    expect(attacker.text).toContain("already sent");
    expect(memoryOutbox.map((m) => m.to)).toEqual(["victim@example.com"]);
    expect((await page("GET", victimLink)).status).toBe(200);
    // The same email may ask again (a lost mail).
    expect((await page("POST", go, { confirm_code: s.user_code, email: "victim@example.com" }, { ip: "203.0.113.5" })).status).toBe(200);
    expect((await approve(linkPath("victim@example.com"), {}, { confirm_code: s.user_code })).status).toBe(200);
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
    expect((await page("POST", go, { confirm_code: s.user_code, email: "bot-mailbox@agentmail.to", "cf-turnstile-response": "t" }, { env: TURNSTILE_ON })).status).toBe(200);
    // The agent reads that mailbox and posts approve with curl: no cookie, and it can't pass Turnstile.
    verify.mockResolvedValue(false);
    const link = linkPath("bot-mailbox@agentmail.to");
    const shown = await page("GET", link, {}, { env: TURNSTILE_ON });
    expect(shown.text).toContain('data-action="go-approve"');
    const r = await page("POST", link, { action: "approve", confirm_code: s.user_code }, { env: TURNSTILE_ON });
    expect(r.status).toBe(403);
    expect(r.text).not.toMatch(/smo_/);
    expect((await poll(s.session_secret)).json.status).toBe("pending");
  });

  it("the browser that asked for the link approves without another check", async () => {
    const { turnstile } = await import("../src/turnstile");
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const s = (await start()).json;
    const sent = await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "h@example.com", "cf-turnstile-response": "t" }, { env: TURNSTILE_ON });
    const setCookie = sent.headers.get("Set-Cookie")!;
    expect(setCookie).toMatch(/^__Host-shellmail_go=[a-z2-7]{32};/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(setCookie).toContain(attr);
    const cookie = `__Host-shellmail_go=${cookieOf(sent.headers)}`;
    verify.mockClear();
    const link = linkPath("h@example.com");
    expect((await page("GET", link, {}, { env: TURNSTILE_ON, headers: { Cookie: cookie } })).text).not.toContain("cf-turnstile");
    const r = await page("POST", link, { action: "approve", confirm_code: s.user_code }, { env: TURNSTILE_ON, headers: { Cookie: cookie } });
    expect(r.status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    // The session stores only a hash of the cookie.
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM start_sessions").first())).not.toContain(cookieOf(sent.headers));
  });

  it("another device approves after passing Turnstile on the approve page (M-3: a scanner can't)", async () => {
    const { turnstile } = await import("../src/turnstile");
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const s = (await start()).json;
    await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "h@example.com", "cf-turnstile-response": "t" }, { env: TURNSTILE_ON });
    const link = linkPath("h@example.com");
    const wrong = { Cookie: "__Host-shellmail_go=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" };
    verify.mockResolvedValueOnce(false);
    expect((await page("POST", link, { action: "deny" }, { env: TURNSTILE_ON, headers: wrong })).status).toBe(403);
    const r = await page("POST", link, { action: "approve", confirm_code: s.user_code, "cf-turnstile-response": "phone" }, { env: TURNSTILE_ON, headers: wrong });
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

describe("I-4: /v2/start can't flood the database", () => {
  it("answers 503 start_busy past START_HOURLY_CAP across all callers", async () => {
    const cap = { START_HOURLY_CAP: "2" };
    expect((await start({}, { ip: "203.0.113.1", env: cap })).status).toBe(201);
    expect((await start({}, { ip: "198.51.100.1", env: cap })).status).toBe(201);
    const r = await start({}, { ip: "192.0.2.1", env: cap });
    expect([r.status, r.json.error]).toEqual([503, "start_busy"]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM start_sessions").first<number>("n")).toBe(2);
    // Invalid values fall back to the default of 200.
    expect((await start({}, { ip: "192.0.2.2", env: { START_HOURLY_CAP: "lots" } })).status).toBe(201);
  });

  it("purges unclaimed owners without a demo inbox in bulk, beyond the per-run inbox limit", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { runRetention } = await import("../src/retention");
    for (let i = 1; i <= 5; i++) await start({}, { ip: `203.0.113.${i}`, env: { TRY_DOMAIN: undefined } });
    await start({}, { ip: "198.51.100.1" }); // with a demo inbox
    const past = new Date(Date.now() - 1000).toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE owners SET unclaimed_expires_at = ? WHERE id <> 'own_detached'").bind(past),
      env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(past),
    ]);
    const m = captureMetrics();
    expect(await runRetention({ ...env, RETENTION_MAX_INBOXES: "1" })).toMatchObject({ unclaimed_purged: 6 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owners WHERE id <> 'own_detached'").first<number>("n")).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens").first<number>("n")).toBe(0);
    expect(m.of("start_funnel").filter(([s]) => s === "expired_unapproved")).toHaveLength(6);
  });
});

describe("I-5: consent phishing into an existing account", () => {
  async function phish() {
    const victim = await signup("victim2@example.com");
    const s = (await start({ client: "mcp/2.0.1" }, { ip: "198.51.100.77" })).json;
    memoryOutbox.length = 0;
    expect((await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "victim2@example.com" })).status).toBe(200);
    return { victim, s, link: linkPath("victim2@example.com") };
  }

  it("P5: the page warns, hides the code and makes the owner type the code their own agent shows", async () => {
    const { s, link } = await phish();
    const shown = await page("GET", link);
    expect(shown.text).toContain("Someone may have sent you this link");
    expect(shown.text).not.toContain(s.user_code);
    // Nor does the link mail: the victim could copy it from there.
    expect(memoryOutbox.map((m) => m.text).join("\n")).not.toContain(s.user_code);
    expect(shown.text).toContain('name="confirm_code"');
    const wrong = await approve(link, {}, { confirm_code: "BBBB-BBBB" });
    expect(wrong.status).toBe(400);
    expect((await approve(link)).status).toBe(400);
    expect((await poll(s.session_secret)).json.status).toBe("pending");
    // A deny needs no code.
    expect(shown.text).toContain('value="deny"');
  });

  it("P5: parallel requests cannot take a probated agent past 3 inboxes", async () => {
    const { s, link } = await phish();
    expect((await approve(link, {}, { confirm_code: s.user_code })).status).toBe(200);
    const tok = (await poll(s.session_secret)).json.agent_token;
    const made = await Promise.all(Array.from({ length: 6 }, (_, i) => call("POST", "/v2/inboxes", { token: tok, body: { for: `probe${i}.com` } })));
    expect(made.filter((r) => r.status === 201)).toHaveLength(2); // the demo inbox is the third
    expect(new Set(made.filter((r) => r.status !== 201).map((r) => `${r.status} ${r.json.error}`))).toEqual(new Set(["403 probation_limit"]));
  });

  it("P5: an added agent is mailed to the owner, with a POST-only revoke, and is on probation", async () => {
    const { victim, s, link } = await phish();
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'owner-mail'").first<number>("n");
    expect((await approve(link, {}, { confirm_code: s.user_code.toLowerCase() })).status).toBe(200);
    const notice = memoryOutbox.find((m) => m.to === "victim2@example.com" && /added/i.test(m.subject))!;
    expect(notice).toBeTruthy();
    expect(notice.text).toContain("mcp/2.0.1");
    const noticePath = /https:\/\/[^\s/]+(\/go\/notice\/[a-z2-7]{32})/.exec(notice.text)![1]!;
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'owner-mail'").first<number>("n")).toBe(before! + 1);

    // Probation: at most 3 live inboxes (the demo counts) for 24 hours.
    const tok = (await poll(s.session_secret)).json.agent_token;
    for (let i = 0; i < 2; i++) expect((await call("POST", "/v2/inboxes", { token: tok, body: { for: `probe${i}.com` } })).status).toBe(201);
    const fourth = await call("POST", "/v2/inboxes", { token: tok, body: { for: "probe2.com" } });
    expect([fourth.status, fourth.json.error]).toEqual([403, "probation_limit"]);

    // The notice page shows, and GET changes nothing.
    const shown = await page("GET", noticePath);
    expect(shown.status).toBe(200);
    expect(shown.text).toContain('value="revoke"');
    expect((await call("POST", "/v2/inboxes", { token: tok, body: { for: "probe3.com" } })).status).toBe(403);
    // Revoke, by POST.
    expect((await page("POST", noticePath, { action: "revoke" })).status).toBe(200);
    expect((await call("GET", "/v2/inboxes", { token: tok })).status).toBe(401);
    // Its inboxes ended with it.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes WHERE expires_at > ?").bind(new Date().toISOString()).first<number>("n")).toBe(0);
    const toks = (await call("GET", "/v2/tokens", { token: victim.owner_key })).json.tokens;
    expect(toks.filter((t: any) => !t.revoked_at)).toHaveLength(1);
  });

  it("the owner's confirmation lifts the probation", async () => {
    const { s, link } = await phish();
    await approve(link, {}, { confirm_code: s.user_code });
    const noticePath = /(\/go\/notice\/[a-z2-7]{32})/.exec(memoryOutbox.at(-1)!.text)![1]!;
    expect((await page("POST", noticePath, { action: "keep" })).status).toBe(200);
    const tok = (await poll(s.session_secret)).json.agent_token;
    for (let i = 0; i < 4; i++) expect((await call("POST", "/v2/inboxes", { token: tok, body: { for: `probe${i}.com` } })).status).toBe(201);
  });

  it("keeping fails closed without Turnstile keys off memory mode; revoking still works", async () => {
    const { s, link } = await phish();
    await approve(link, {}, { confirm_code: s.user_code });
    const noticePath = /(\/go\/notice\/[a-z2-7]{32})/.exec(memoryOutbox.at(-1)!.text)![1]!;
    const off = { env: { MAILER_MODE: "resend" as const, RESEND_API_KEY: "re_x" } };
    expect((await page("POST", noticePath, { action: "keep" }, off)).status).toBe(503);
    const tok = (await poll(s.session_secret)).json.agent_token;
    for (let i = 0; i < 2; i++) await call("POST", "/v2/inboxes", { token: tok, body: { for: `probe${i}.com` } });
    expect((await call("POST", "/v2/inboxes", { token: tok, body: { for: "probe2.com" } })).json.error).toBe("probation_limit");
    expect((await page("POST", noticePath, { action: "revoke" }, off)).status).toBe(200);
  });

  it("refuses the approval when the notice can't be mailed (owner-mail budget spent)", async () => {
    const { s, link } = await phish();
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 80) INSERT INTO rate_events (key, ts) SELECT 'owner-mail', ? FROM n").bind(new Date().toISOString()).run();
    const r = await approve(link, {}, { confirm_code: s.user_code });
    expect(r.status).toBe(503);
    expect((await poll(s.session_secret)).json.status).toBe("pending");
  });

  it("an unknown notice link is a 404", async () => {
    expect((await page("GET", `/go/notice/${"a".repeat(32)}`)).status).toBe(404);
    expect((await page("POST", `/go/notice/${"a".repeat(32)}`, { action: "revoke" })).status).toBe(404);
  });
});

describe("M-1: an unclaimed token stops at its owner's expiry", () => {
  it("P4: past unclaimed_expires_at the token is refused even before retention runs", async () => {
    const s = (await start()).json;
    const tok = s.demo.agent_token;
    expect((await call("GET", "/v2/inboxes", { token: tok })).status).toBe(200);
    await env.DB.prepare("UPDATE owners SET unclaimed_expires_at = ? WHERE id <> 'own_detached'").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await call("GET", "/v2/inboxes", { token: tok })).status).toBe(401);
    expect((await call("GET", `/v2/inboxes/${s.demo.inbox_id}/code?wait=0`, { token: tok })).status).toBe(401);
  });
});

describe("M-2: Turnstile answers must be for this page", () => {
  const keys = { ...env, TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET: "secret" };
  const answer = (body: object) => vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body)));

  it("accepts only a success for the expected hostname and action", async () => {
    const { turnstile } = await import("../src/turnstile");
    const want = { hostname: "shellmail.test", action: "go-link" as const };
    answer({ success: true, hostname: "shellmail.test", action: "go-link" });
    expect(await turnstile.verify(keys, "t", "1.2.3.4", want)).toBe(true);
    vi.restoreAllMocks();
    answer({ success: true, hostname: "evil.example", action: "go-link" });
    expect(await turnstile.verify(keys, "t", "1.2.3.4", want)).toBe(false);
    vi.restoreAllMocks();
    answer({ success: true, hostname: "shellmail.test", action: "go-approve" });
    expect(await turnstile.verify(keys, "t", "1.2.3.4", want)).toBe(false);
    vi.restoreAllMocks();
    answer({ success: true });
    expect(await turnstile.verify(keys, "t", "1.2.3.4", want)).toBe(false);
  });

  it("each page asks for its own action on the request's hostname", async () => {
    const { turnstile } = await import("../src/turnstile");
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const on = { TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET: "secret" };
    const s = (await start()).json;
    await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "h@example.com", "cf-turnstile-response": "t" }, { env: on });
    expect(verify.mock.calls[0]![3]).toEqual({ hostname: new URL(s.verify_url).hostname, action: "go-link" });
    await page("POST", linkPath("h@example.com"), { action: "approve", confirm_code: s.user_code, "cf-turnstile-response": "t" }, { env: on });
    expect(verify.mock.calls[1]![3]).toMatchObject({ action: "go-approve" });
  });
});

describe("M-6: a long-poll writes no rate row", () => {
  it("counts wait=0 polls and answers that return at once, not pending long-polls", async () => {
    const { clock } = await import("../src/lib/http");
    const real = { ...clock };
    let now = 0;
    clock.now = () => now;
    clock.sleep = async (ms) => { now += ms; };
    const rows = () => env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key LIKE 'poll:%'").first<number>("n");
    try {
      const s = (await start()).json;
      for (let i = 0; i < 3; i++) await call("POST", "/v2/start/poll", { body: { session_secret: s.session_secret, wait: 10 } });
      expect(await rows()).toBe(0);
      await poll(s.session_secret);
      expect(await rows()).toBe(1);
      await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "h@example.com" });
      await approve(linkPath("h@example.com"), {}, { confirm_code: s.user_code });
      // Approved: a long-poll returns at once, so it counts.
      await call("POST", "/v2/start/poll", { body: { session_secret: s.session_secret, wait: 10 } });
      expect(await rows()).toBe(2);
    } finally {
      Object.assign(clock, real);
    }
  });
});

describe("M-7: the link is stored before it is mailed", () => {
  it("the link row exists when the mail goes out, and a failed send releases the session", async () => {
    const s = (await start()).json;
    let seen: Promise<unknown> | undefined;
    const push = vi.spyOn(memoryOutbox, "push").mockImplementationOnce(() => {
      seen = env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes WHERE purpose = 'link'").first<number>("n");
      throw new Error("send failed");
    });
    expect((await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "typo@example.com" })).status).toBe(500);
    expect(await seen).toBe(1);
    // Nothing stays behind: no link, and another address may be used.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes").first<number>("n")).toBe(0);
    push.mockRestore();
    expect((await page("POST", goPath(s.verify_url), { confirm_code: s.user_code, email: "right@example.com" })).status).toBe(200);
    expect((await approve(linkPath("right@example.com"), {}, { confirm_code: s.user_code })).status).toBe(200);
  });

  it("two racing requests for different emails can't both send", async () => {
    const s = (await start()).json;
    const go = goPath(s.verify_url);
    const [a, b] = await Promise.all([page("POST", go, { confirm_code: s.user_code, email: "a@example.com" }), page("POST", go, { confirm_code: s.user_code, email: "b@example.com" })]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(memoryOutbox).toHaveLength(1);
  });
});
