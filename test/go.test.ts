// test/go.test.ts — the approval pages (proposal 5.3, 5.7, 5.8; section 7 tests 8-10, 13, 14).
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { turnstile } from "../src/turnstile";
import { call, emailKey, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";
import { goPath, linkPath, page, start } from "./start-helpers";

const TURNSTILE_ON = { TURNSTILE_SITE_KEY: "0x4AAAAAAA-site", TURNSTILE_SECRET: "0x4AAAAAAA-secret" };
const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...args).first<{ n: number }>())!.n;

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => vi.restoreAllMocks());

async function session(body: Record<string, unknown> = {}, opts: Parameters<typeof start>[1] = {}) {
  const s = (await start(body, opts)).json;
  return { ...s, go: goPath(s.verify_url) };
}

describe("GET /go/:code", () => {
  it("shows the code, the client, the prefilled email and the Turnstile widget", async () => {
    const s = await session({ email: "human@example.com", client: "mcp/2.0.1" });
    const r = await page("GET", s.go, {}, { env: TURNSTILE_ON });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(r.text).toContain(s.user_code);
    expect(r.text).toContain("mcp/2.0.1");
    expect(r.text).toContain('value="human@example.com"');
    expect(r.text).toContain('<form method="post"');
    expect(r.text).toContain('class="cf-turnstile" data-sitekey="0x4AAAAAAA-site"');
    // The only script is Turnstile's.
    expect([...r.text.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual(['<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer>']);
  });

  it("sends safe headers", async () => {
    const s = await session();
    const r = await page("GET", s.go, {}, { env: TURNSTILE_ON });
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const csp = r.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src https://challenges.cloudflare.com");
    // Without Turnstile, no script may run at all.
    expect((await page("GET", s.go)).headers.get("Content-Security-Policy")).not.toContain("script-src");
  });

  it("accepts the code in any case, with or without the dash", async () => {
    const s = await session();
    expect((await page("GET", `/go/${s.user_code.replace("-", "").toLowerCase()}`)).status).toBe(200);
  });

  it("is a 404 for an unknown, malformed or expired code", async () => {
    const s = await session();
    expect((await page("GET", "/go/BBBB-BBBB")).status).toBe(404);
    expect((await page("GET", "/go/AAAA-1111")).status).toBe(404);
    await env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(new Date(Date.now() - 1000).toISOString()).run();
    const r = await page("GET", s.go);
    expect(r.status).toBe(404);
    expect(r.text).not.toContain(s.user_code);
  });

  it("escapes what the agent supplied", async () => {
    const s = await session({ email: "o'brien@example.com" });
    const r = await page("GET", s.go);
    expect(r.text).toContain('value="o&#39;brien@example.com"');
  });

  it("limits misses per network: the 31st unknown code in an hour is refused", async () => {
    for (let i = 0; i < 30; i++) expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "198.51.100.1" })).status).toBe(404);
    expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "198.51.100.1" })).status).toBe(429);
    expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "198.51.100.2" })).status).toBe(429); // same /24
    expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "203.0.113.1" })).status).toBe(404);
  });

  it("says sign-in by link is unavailable when Turnstile is not configured off memory mode", async () => {
    const s = await session();
    const r = await page("GET", s.go, {}, { env: { MAILER_MODE: "resend" } });
    expect(r.status).toBe(503);
    expect(r.text).not.toContain("<form");
    expect(r.text).toContain("POST /v2/owners");
  });
});

describe("POST /go/:code sends a magic link", () => {
  it("sends nothing at /v2/start, nothing on a failing Turnstile token, one link on a passing one", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const s = await session({ email: "human@example.com" });
    expect(memoryOutbox).toHaveLength(0);

    verify.mockResolvedValueOnce(false);
    const bad = await page("POST", s.go, { email: "human@example.com", "cf-turnstile-response": "bad" }, { env: TURNSTILE_ON, ip: "203.0.113.5" });
    expect(bad.status).toBe(403);
    expect(bad.text).toContain("<form");
    expect(memoryOutbox).toHaveLength(0);
    expect(await count("owner_codes")).toBe(0);

    verify.mockResolvedValueOnce(true);
    const ok = await page("POST", s.go, { email: "human@example.com", "cf-turnstile-response": "good" }, { env: TURNSTILE_ON, ip: "203.0.113.5" });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("Check your email");
    expect(verify.mock.calls.map((c) => [c[1], c[2]])).toEqual([["bad", "203.0.113.5"], ["good", "203.0.113.5"]]);
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0]!.to).toBe("human@example.com");
    expect(memoryOutbox[0]!.text).toContain(s.user_code);
    expect(linkPath("human@example.com")).toMatch(/^\/go\/link\/[a-z2-7]{32}$/);
    const row = await env.DB.prepare("SELECT email, purpose, session_id, attempts FROM owner_codes").first<any>();
    expect(row).toEqual({ email: "human@example.com", purpose: "link", session_id: expect.stringMatching(/^ses_/), attempts: 0 });
    // The link itself is stored only as a hash.
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM owner_codes").all())).not.toContain(linkPath("human@example.com").slice(9));
  });

  it("without a Turnstile token, sends nothing when Turnstile is on", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const s = await session();
    expect((await page("POST", s.go, { email: "human@example.com" }, { env: TURNSTILE_ON })).status).toBe(403);
    expect(verify).toHaveBeenCalledWith(expect.anything(), "", expect.any(String));
    expect(memoryOutbox).toHaveLength(0);
  });

  it("needs no Turnstile in memory mode without keys", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const s = await session();
    expect((await page("POST", s.go, { email: "human@example.com" })).status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    expect(memoryOutbox).toHaveLength(1);
  });

  it("fails closed without Turnstile keys off memory mode", async () => {
    const s = await session();
    const r = await page("POST", s.go, { email: "human@example.com" }, { env: { MAILER_MODE: "resend", RESEND_API_KEY: "re_x" } });
    expect(r.status).toBe(503);
    expect(memoryOutbox).toHaveLength(0);
    expect(await count("owner_codes")).toBe(0);
  });

  it("refuses reserved and malformed emails", async () => {
    const s = await session();
    for (const email of [`x@${env.DOMAIN}`, `x@${env.TRY_DOMAIN}`, "unclaimed+own_x@unclaimed.invalid", "not an email"]) {
      const r = await page("POST", s.go, { email });
      expect(r.status, email).toBe(400);
      expect(r.text).toContain("<form");
    }
    expect(memoryOutbox).toHaveLength(0);
  });

  it("shares the owner-code limits per email: the 6th mail in an hour across Gmail variants is refused", async () => {
    const variants = ["a.b@gmail.com", "ab+1@gmail.com", "AB@googlemail.com", "a.b+x@gmail.com", "ab@gmail.com"];
    for (const [i, email] of variants.entries()) {
      const s = await session({}, { ip: `203.0.113.${i + 1}` });
      expect((await page("POST", s.go, { email }, { ip: `198.51.${i}.1` })).status, email).toBe(200);
    }
    const s = await session({}, { ip: "203.0.113.99" });
    const r = await page("POST", s.go, { email: "a.b@gmail.com" }, { ip: "198.51.99.1" });
    expect(r.status).toBe(429);
    expect(memoryOutbox).toHaveLength(5);
    // The same buckets as POST /v2/owners: signup is refused too.
    expect((await call("POST", "/v2/owners", { body: { email: "ab@gmail.com" } })).status).toBe(429);
    expect(await count("rate_events WHERE key = ?", await emailKey("code", "ab@gmail.com"))).toBe(5);
  });

  it("spends the owner-mail budget: at OWNER_MAIL_DAILY_CAP it answers mailer_busy and sends nothing", async () => {
    const cap = { OWNER_MAIL_DAILY_CAP: "1" };
    const s = await session();
    expect((await page("POST", s.go, { email: "one@example.com" }, { env: cap })).status).toBe(200);
    const r = await page("POST", s.go, { email: "two@example.com" }, { env: cap });
    expect(r.status).toBe(503);
    expect(r.text).toContain("Try again in 24 hours.");
    expect(memoryOutbox.map((m) => m.to)).toEqual(["one@example.com"]);
  });

  it("refuses the 11th attempt on one code in a day, failed Turnstile checks included", async () => {
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(false);
    const s = await session();
    for (let i = 0; i < 10; i++) expect((await page("POST", s.go, { email: "h@example.com" }, { env: TURNSTILE_ON, ip: `203.0.113.${i}` })).status).toBe(403);
    verify.mockResolvedValue(true);
    const r = await page("POST", s.go, { email: "h@example.com" }, { env: TURNSTILE_ON, ip: "198.51.100.200" });
    expect(r.status).toBe(429);
    expect(memoryOutbox).toHaveLength(0);
  });

  it("a newer link replaces the older one for the same email", async () => {
    const s = await session();
    await page("POST", s.go, { email: "h@example.com" });
    const first = linkPath("h@example.com");
    await page("POST", s.go, { email: "h@example.com" });
    expect(linkPath("h@example.com")).not.toBe(first);
    expect(await count("owner_codes")).toBe(1);
    expect(await env.DB.prepare("SELECT email FROM start_sessions").first<string>("email")).toBe("h@example.com");
  });

  it("counts link_sent and the link mail", async () => {
    const m = captureMetrics();
    const s = await session({ client: "cli/2.0.0" });
    await page("POST", s.go, { email: "h@example.com" });
    expect(m.of("start_funnel")).toContainEqual(["link_sent", "cli"]);
    expect(m.of("owner_code_email")).toEqual([["link", "sent"]]);
  });
});

describe("POST /v2/owners/verify leaves magic links alone", () => {
  it("does not spend a link's attempts on code guesses, nor delete it on success", async () => {
    await signup("h@example.com");
    const s = await session();
    await page("POST", s.go, { email: "h@example.com" });
    for (let i = 0; i < 6; i++) await call("POST", "/v2/owners/verify", { body: { email: "h@example.com", code: "000000" } });
    expect(await env.DB.prepare("SELECT attempts FROM owner_codes WHERE purpose = 'link'").first<number>("attempts")).toBe(0);
    await call("POST", "/v2/owners/recover", { body: { email: "h@example.com" } });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
    expect((await call("POST", "/v2/owners/verify", { body: { email: "h@example.com", code } })).status).toBe(200);
    expect(await count("owner_codes WHERE purpose = 'link'")).toBe(1);
  });
});
