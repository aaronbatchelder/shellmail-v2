// test/owners-turnstile.test.ts — Turnstile on POST /v2/owners and /v2/owners/recover, and their /signup and
// /recover pages. Like the /go pages: on with both keys, not needed with the memory mailer and no keys, and
// refused (fail closed) with a real mailer and no keys.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { memoryOutbox } from "../src/mailer";
import { turnstile } from "../src/turnstile";
import { call, signup } from "./helpers";
import { callWith } from "./metrics-helpers";
import { page } from "./start-helpers";

const TURNSTILE_ON = { TURNSTILE_SITE_KEY: "0x4AAAAAAA-site", TURNSTILE_SECRET: "0x4AAAAAAA-secret" };
const ON = { ...env, ...TURNSTILE_ON } as Env;
const UNAVAILABLE = { MAILER_MODE: "resend" as const, RESEND_API_KEY: "re_x" };
const ROUTES = [
  ["/v2/owners", "owner-signup", "/signup"],
  ["/v2/owners/recover", "owner-recover", "/recover"],
] as const;

const rateRows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events").first<{ n: number }>())!.n;
const codeRows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes").first<{ n: number }>())!.n;

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => vi.restoreAllMocks());

describe.each(ROUTES)("POST %s with Turnstile on", (path, action, pagePath) => {
  // The recovery code goes only to an existing owner; the signup one to anyone.
  const email = "turn@example.com";
  const prepare = async () => {
    if (action === "owner-recover") await signup(email);
    memoryOutbox.length = 0;
    await env.DB.prepare("DELETE FROM rate_events").run();
    await env.DB.prepare("DELETE FROM owner_codes").run();
  };

  it("refuses a missing token with 403, sending nothing and spending no limit or mail budget", async () => {
    await prepare();
    const verify = vi.spyOn(turnstile, "verify");
    const r = await callWith("POST", path, { body: { email }, env: ON });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ error: "turnstile_failed" });
    expect(r.json.next_step).toContain(`https://shellmail.test${pagePath}`);
    expect(r.json.next_step).toContain("POST /v2/start");
    // The real check refuses an empty token without asking Cloudflare.
    expect(await verify.mock.results[0]!.value).toBe(false);
    expect(memoryOutbox).toHaveLength(0);
    expect(await rateRows()).toBe(0);
    expect(await codeRows()).toBe(0);
  });

  it("refuses a failing token with 403, sending nothing and spending no limit or mail budget", async () => {
    await prepare();
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(false);
    const r = await callWith("POST", path, { body: { email, turnstile_token: "bad" }, env: ON });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("turnstile_failed");
    expect(verify).toHaveBeenCalledWith(expect.anything(), "bad", "unknown", { hostname: "shellmail.test", action });
    expect(memoryOutbox).toHaveLength(0);
    expect(await rateRows()).toBe(0);
    expect(await codeRows()).toBe(0);
  });

  it.each([
    ["body field turnstile_token", { turnstile_token: "good" }, {}],
    ["CF-Turnstile-Response header", {}, { "CF-Turnstile-Response": "good" }],
  ])("sends the code with a passing token in the %s", async (_where, extra, headers) => {
    await prepare();
    const verify = vi.spyOn(turnstile, "verify").mockImplementation(async (_e, token, _ip, expect_) => token === "good" && expect_.action === action);
    const r = await callWith("POST", path, { body: { email, ...extra }, headers, env: ON });
    expect(r.status).toBe(202);
    expect(verify).toHaveBeenCalledOnce();
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0]!.to).toBe(email);
    expect(await codeRows()).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'owner-mail'").first<{ n: number }>())!.n).toBe(1);
  });

  it("does not take a token issued for the other route", async () => {
    await prepare();
    vi.spyOn(turnstile, "verify").mockImplementation(async (_e, _t, _ip, expect_) => expect_.action !== action);
    expect((await callWith("POST", path, { body: { email, turnstile_token: "t" }, env: ON })).status).toBe(403);
    expect(memoryOutbox).toHaveLength(0);
  });

  it("checks the email before asking Cloudflare", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const r = await callWith("POST", path, { body: { email: "nope", turnstile_token: "t" }, env: ON });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_email");
    expect(verify).not.toHaveBeenCalled();
  });
});

describe.each(ROUTES)("POST %s without Turnstile keys", (path, _action, pagePath) => {
  it("works with the memory mailer (tests, local dev) and asks nothing of Cloudflare", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    if (path === "/v2/owners/recover") await signup("dev@example.com");
    memoryOutbox.length = 0;
    expect((await call("POST", path, { body: { email: "dev@example.com" } })).status).toBe(202);
    expect(memoryOutbox).toHaveLength(1);
    expect(verify).not.toHaveBeenCalled();
  });

  it("is refused with a real mailer, as the /go pages are, before anything is spent", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    const r = await call("POST", path, { body: { email: "real@example.com" }, env: UNAVAILABLE });
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ error: "turnstile_unavailable" });
    expect(r.json.next_step).toContain("TURNSTILE_SITE_KEY and TURNSTILE_SECRET");
    expect(fetched).not.toHaveBeenCalled();
    expect(await rateRows()).toBe(0);
    expect(await codeRows()).toBe(0);
    // Its page says the same.
    for (const method of ["GET", "POST"] as const) {
      const p = await page(method, pagePath, { email: "real@example.com" }, { env: UNAVAILABLE });
      expect(p.status).toBe(503);
      expect(p.text).not.toContain("<form");
      expect(p.text).toContain("TURNSTILE_SITE_KEY and TURNSTILE_SECRET");
    }
    expect(await rateRows()).toBe(0);
  });
});

describe.each(ROUTES)("the %s page", (_path, action, pagePath) => {
  const email = "page@example.com";
  const prepare = async () => {
    if (action === "owner-recover") await signup(email);
    memoryOutbox.length = 0;
    await env.DB.prepare("DELETE FROM rate_events").run();
  };

  it("shows an email field and the widget for its action, with Turnstile's script only", async () => {
    const r = await page("GET", pagePath, {}, { env: TURNSTILE_ON });
    expect(r.status).toBe(200);
    expect(r.text).toContain('<form method="post"');
    expect(r.text).toContain('name="email"');
    expect(r.text).toContain(`class="cf-turnstile" data-sitekey="0x4AAAAAAA-site" data-action="${action}"`);
    expect([...r.text.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual(['<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer>']);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const csp = r.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("script-src https://challenges.cloudflare.com");
  });

  it("shows no widget and allows no script without keys and with the memory mailer", async () => {
    const r = await page("GET", pagePath);
    expect(r.status).toBe(200);
    expect(r.text).not.toContain("cf-turnstile");
    expect(r.headers.get("Content-Security-Policy")).not.toContain("script-src");
  });

  it("sends nothing on a failing token and shows the form again", async () => {
    await prepare();
    vi.spyOn(turnstile, "verify").mockResolvedValue(false);
    const r = await page("POST", pagePath, { email, "cf-turnstile-response": "bad" }, { env: TURNSTILE_ON });
    expect(r.status).toBe(403);
    expect(r.text).toContain("did not pass");
    expect(r.text).toContain(`value="${email}"`);
    expect(memoryOutbox).toHaveLength(0);
    expect(await rateRows()).toBe(0);
  });

  it("sends the code on a passing token and says how to verify it", async () => {
    await prepare();
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const r = await page("POST", pagePath, { email, "cf-turnstile-response": "good" }, { env: TURNSTILE_ON, ip: "203.0.113.9" });
    expect(r.status).toBe(200);
    expect(verify).toHaveBeenCalledWith(expect.anything(), "good", "203.0.113.9", { hostname: "shellmail.test", action });
    expect(r.text).toContain("Check your email");
    expect(r.text).toContain("https://shellmail.test/v2/owners/verify");
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0]!.to).toBe(email);
  });

  it("re-shows the form, escaped, for an invalid email", async () => {
    const r = await page("POST", pagePath, { email: `o'brien"<b>@${env.DOMAIN}` });
    expect(r.status).toBe(400);
    expect(r.text).toContain("value=\"o&#39;brien&quot;&lt;b&gt;@");
    expect(r.text).not.toContain("<b>@");
  });

  it("shows a rate limit as a page", async () => {
    await prepare();
    for (let i = 0; i < 5; i++) await page("POST", pagePath, { email });
    const r = await page("POST", pagePath, { email });
    expect(r.status).toBe(429);
    expect(r.headers.get("Content-Type")).toMatch(/^text\/html/);
  });
});

describe("the code from /signup", () => {
  it("verifies with POST /v2/owners/verify into a new owner", async () => {
    vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    await page("POST", "/signup", { email: "fresh@example.com", "cf-turnstile-response": "good" }, { env: TURNSTILE_ON });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
    const r = await call("POST", "/v2/owners/verify", { body: { email: "fresh@example.com", code } });
    expect(r.status).toBe(200);
    expect(r.json.owner_key).toMatch(/^smo_/);
  });
});

describe("POST /v2/owners/verify", () => {
  it("sends no mail, so it needs no Turnstile token", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const r = await callWith("POST", "/v2/owners/verify", { body: { email: "x@example.com", code: "123456" }, env: ON });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_code");
    expect(verify).not.toHaveBeenCalled();
    expect(memoryOutbox).toHaveLength(0);
  });
});
