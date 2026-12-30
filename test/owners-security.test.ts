import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { getMailer, memoryOutbox } from "../src/mailer";
import { sha256Hex } from "../src/lib/crypto";
import { turnstile } from "../src/turnstile";
import { call, emailKey, signup } from "./helpers";

const lastCode = () => /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
const wrongFor = (code: string) => (code === "000000" ? "111111" : "000000");
const start = (email: string) => call("POST", "/v2/owners", { body: { email } });
const verify = (email: string, code: string) => call("POST", "/v2/owners/verify", { body: { email, code } });
// A real mailer needs Turnstile on these routes; the check itself is stubbed to pass.
const TURNSTILE_ON = { TURNSTILE_SITE_KEY: "0x4AAAAAAA-site", TURNSTILE_SECRET: "0x4AAAAAAA-secret" };
const passTurnstile = () => vi.spyOn(turnstile, "verify").mockResolvedValue(true);

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("codes", () => {
  it("are stored hashed, expire in 15 minutes and never appear in a response", async () => {
    const before = Date.now();
    const r = await start("h@example.com");
    const code = lastCode();
    expect(r.text).not.toContain(code);
    const row = await env.DB.prepare("SELECT code_hash, expires_at FROM owner_codes").first<{ code_hash: string; expires_at: string }>();
    expect(row!.code_hash).toBe(await sha256Hex(code));
    const ttl = Date.parse(row!.expires_at) - before;
    expect(ttl).toBeGreaterThanOrEqual(15 * 60_000);
    expect(ttl).toBeLessThan(16 * 60_000);
  });

  it("are refused once expired", async () => {
    await start("e@example.com");
    await env.DB.prepare("UPDATE owner_codes SET expires_at = ?").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await verify("e@example.com", lastCode())).json.error).toBe("invalid_code");
  });

  it("still work on the fifth try", async () => {
    await start("f@example.com");
    const code = lastCode();
    for (let i = 0; i < 4; i++) await verify("f@example.com", wrongFor(code));
    expect((await verify("f@example.com", code)).status).toBe(200);
  });

  it("allow no more than 5 guesses even when sent in parallel", async () => {
    await start("p@example.com");
    const code = lastCode();
    const guesses = [...Array(20).fill(wrongFor(code)), code];
    const results = await Promise.all(guesses.map((g) => verify("p@example.com", g)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(0);
  });

  it("can be redeemed only once when submitted in parallel", async () => {
    await start("o@example.com");
    const code = lastCode();
    const results = await Promise.all([1, 2, 3].map(() => verify("o@example.com", code)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
  });
});

describe("a resend that cannot be delivered", () => {
  it.each(["/v2/owners", "/v2/owners/recover"])("leaves the delivered code working (%s)", async (path) => {
    await signup("r@example.com");
    await call("POST", path, { body: { email: "r@example.com" } });
    const code = lastCode();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(memoryOutbox, "push").mockImplementationOnce(() => { throw new Error("mail down"); });
    await call("POST", path, { body: { email: "r@example.com" } });
    expect((await verify("r@example.com", code)).status).toBe(200);
  });

  it("keeps the guesses already spent on the delivered code", async () => {
    await start("k@example.com");
    const code = lastCode();
    for (let i = 0; i < 5; i++) await verify("k@example.com", wrongFor(code));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(memoryOutbox, "push").mockImplementationOnce(() => { throw new Error("mail down"); });
    await start("k@example.com");
    expect((await verify("k@example.com", code)).status).toBe(400);
  });
});

describe("input that cannot be a code", () => {
  it("is refused without spending an attempt", async () => {
    await start("m@example.com");
    const code = lastCode();
    for (const bad of ["", "12345", "1234567", "abcdef", "12 456", "000000x"]) {
      expect((await verify("m@example.com", bad)).json.error).toBe("invalid_code");
    }
    const row = await env.DB.prepare("SELECT attempts FROM owner_codes").first<{ attempts: number }>();
    expect(row!.attempts).toBe(0);
    expect((await verify("m@example.com", code)).status).toBe(200);
  });
});

describe("email validation", () => {
  it.each([",", "<", ">", '"', ";", " ", "\t", "\n"])("rejects %j anywhere in the address", async (ch) => {
    for (const email of [`a${ch}b@example.com`, `a@exa${ch}mple.com`]) {
      const r = await start(email);
      expect(r.json.error).toBe("invalid_email");
    }
    expect(memoryOutbox).toHaveLength(0);
  });

  it("rejects an apostrophe in the domain but allows one in the local part", async () => {
    expect((await start("a@exa'mple.com")).json.error).toBe("invalid_email");
    expect((await start("o'brien@example.com")).status).toBe(202);
  });
});

describe("rate limits", () => {
  it("limit verify calls to 30 an hour per IP, without spending attempts once blocked", async () => {
    await start("v@example.com");
    const code = lastCode();
    for (let i = 0; i < 30; i++) expect((await verify(`n${i}@example.com`, "000000")).status).toBe(400);
    const blocked = await verify("v@example.com", code);
    expect(blocked.status).toBe(429);
    const row = await env.DB.prepare("SELECT attempts FROM owner_codes").first<{ attempts: number }>();
    expect(row!.attempts).toBe(0);
  });

  it.each(["/v2/owners", "/v2/owners/recover"])("cap code emails at 10 a day per email on %s", async (path) => {
    // Older than the hourly window, inside the daily one.
    const earlier = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const key = await emailKey("code-day", "d@example.com");
    const seed = () => env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").bind(key, earlier).run();
    for (let i = 0; i < 9; i++) await seed();
    const ask = () => call("POST", path, { body: { email: "d@example.com" } });
    expect((await ask()).status).toBe(202);
    expect((await ask()).status).toBe(429);
  });

  it("hold when requests arrive in parallel", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => start("burst@example.com")));
    expect(results.filter((r) => r.status === 202)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
  });

  it("do not let a blocked IP use up another email's allowance", async () => {
    // No CF-Connecting-IP in tests, so every call shares one IP bucket (20 per hour).
    for (let i = 0; i < 20; i++) await start(`ip${i}@example.com`);
    expect((await start("victim@example.com")).status).toBe(429);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ?").bind(await emailKey("code", "victim@example.com")).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });
});

describe("recover", () => {
  it("answers the same for known and unknown emails when the mailer fails", async () => {
    await signup("known@example.com");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(memoryOutbox, "push").mockImplementation(() => { throw new Error("mail down"); });
    const known = await call("POST", "/v2/owners/recover", { body: { email: "known@example.com" } });
    const unknown = await call("POST", "/v2/owners/recover", { body: { email: "ghost@example.com" } });
    expect(known.status).toBe(202);
    expect([known.status, known.text]).toEqual([unknown.status, unknown.text]);
  });
});

describe("recover timing", () => {
  it("returns 202 while the mail send is still pending", async () => {
    await signup("slow@example.com");
    passTurnstile();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let delivered = false;
    vi.stubGlobal("fetch", async () => {
      await gate;
      delivered = true;
      return new Response("{}");
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://shellmail.test/v2/owners/recover", { method: "POST", body: JSON.stringify({ email: "slow@example.com" }) }),
      { ...env, ...TURNSTILE_ON, MAILER_MODE: "resend", RESEND_API_KEY: "k" },
      ctx,
    );
    expect(res.status).toBe(202);
    expect(delivered).toBe(false);
    release();
    await waitOnExecutionContext(ctx);
    expect(delivered).toBe(true);
  });
});

describe("resend mailer", () => {
  const mail = { to: "a@example.com", subject: "s", text: "secret 123456" };
  const send = () => getMailer({ ...env, MAILER_MODE: "resend", RESEND_API_KEY: "k" }).send(mail);

  it.each([
    ["ShellMail <codes@verified.example>", "ShellMail <codes@verified.example>"],
    [undefined, `ShellMail <noreply@${env.DOMAIN}>`],
    ["", `ShellMail <noreply@${env.DOMAIN}>`],
  ])("sends from MAIL_FROM, else noreply@DOMAIN (%j)", async (MAIL_FROM, from) => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
    vi.stubGlobal("fetch", fetched);
    await getMailer({ ...env, MAILER_MODE: "resend", RESEND_API_KEY: "k", MAIL_FROM }).send(mail);
    expect(JSON.parse(fetched.mock.calls[0]![1].body as string).from).toBe(from);
  });

  it("reports a network error as mail_send_failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => { throw new TypeError("network down"); });
    await expect(send()).rejects.toMatchObject({ status: 502, code: "mail_send_failed" });
  });

  it("logs the Resend status on failure, without the email", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response("secret 123456", { status: 422 }));
    await expect(send()).rejects.toMatchObject({ code: "mail_send_failed" });
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain("422");
    expect(logged).not.toContain("123456");
  });
});

describe("missing Resend key", () => {
  it.each([undefined, ""])("signup answers 503 without sending or storing a code (key %j)", async (key) => {
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    passTurnstile();
    const fetched = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetched);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://shellmail.test/v2/owners", { method: "POST", body: JSON.stringify({ email: "nokey@example.com" }) }),
      { ...env, ...TURNSTILE_ON, MAILER_MODE: "resend", RESEND_API_KEY: key },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "mailer_unavailable" });
    expect(fetched).not.toHaveBeenCalled();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes").first<{ n: number }>())!.n).toBe(0);
    expect(logs.mock.calls).toEqual([["mailer_misconfigured"]]);
  });
});
