import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMailer, memoryOutbox } from "../src/mailer";
import { sha256Hex } from "../src/lib/crypto";
import { call, signup } from "./helpers";

const lastCode = () => /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
const wrongFor = (code: string) => (code === "000000" ? "111111" : "000000");
const start = (email: string) => call("POST", "/v2/owners", { body: { email } });
const verify = (email: string, code: string) => call("POST", "/v2/owners/verify", { body: { email, code } });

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

describe("rate limits", () => {
  it("hold when requests arrive in parallel", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => start("burst@example.com")));
    expect(results.filter((r) => r.status === 202)).toHaveLength(5);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
  });

  it("do not let a blocked IP use up another email's allowance", async () => {
    // No CF-Connecting-IP in tests, so every call shares one IP bucket (20 per hour).
    for (let i = 0; i < 20; i++) await start(`ip${i}@example.com`);
    expect((await start("victim@example.com")).status).toBe(429);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'code:victim@example.com'").first<{ n: number }>();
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

describe("resend mailer", () => {
  const mail = { to: "a@example.com", subject: "s", text: "secret 123456" };
  const send = () => getMailer({ ...env, MAILER_MODE: "resend", RESEND_API_KEY: "k" }).send(mail);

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
