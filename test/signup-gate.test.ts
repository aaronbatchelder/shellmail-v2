// test/signup-gate.test.ts — the owner-signup gate (proposal 5.1).
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";

const start = (email: string, opts: Parameters<typeof call>[2] = {}) => call("POST", "/v2/owners", { ...opts, body: { email } });
const rateRows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events").first<{ n: number }>())!.n;

beforeEach(() => { memoryOutbox.length = 0; });

describe("reserved owner emails", () => {
  it.each([
    `x@${env.DOMAIN}`,
    `X@${env.DOMAIN.toUpperCase()}`,
    `x@sub.${env.DOMAIN}`,
    `x@a.b.${env.DOMAIN}`,
    "unclaimed+own_x@unclaimed.invalid",
    "a@foo.test",
    "a@foo.example",
    "a@foo.localhost",
    "a@FOO.INVALID",
  ])("refuses %s with invalid_email and sends nothing", async (email) => {
    for (const path of ["/v2/owners", "/v2/owners/recover"]) {
      const r = await call("POST", path, { body: { email } });
      expect(r.status).toBe(400);
      expect(r.json).toMatchObject({ error: "invalid_email", message: "Use your own email, not a ShellMail address." });
      expect(r.json.next_step).toEqual(expect.any(String));
    }
    expect(memoryOutbox).toHaveLength(0);
    expect(await rateRows()).toBe(0);
  });

  it("refuses DOMAIN and its subdomains, but not look-alike domains", async () => {
    const live = { DOMAIN: "shellmail.ai" };
    expect((await start("x@shellmail.ai", { env: live })).status).toBe(400);
    expect((await start("x@mx.shellmail.ai", { env: live })).status).toBe(400);
    expect((await start("x@myshellmail.ai", { env: live })).status).toBe(202);
    expect((await start("x@shellmail.ai.evil.com", { env: live })).status).toBe(202);
    expect(memoryOutbox.map((m) => m.to)).toEqual(["x@myshellmail.ai", "x@shellmail.ai.evil.com"]);
  });

  it("refuses the extra domains in RESERVED_EMAIL_DOMAINS and their subdomains", async () => {
    const extra = { RESERVED_EMAIL_DOMAINS: " Try.Example.net , other.org,," };
    for (const email of ["x@try.example.net", "x@a.try.example.net", "x@other.org"]) {
      expect((await start(email, { env: extra })).json.error).toBe("invalid_email");
    }
    expect((await start("x@example.net", { env: extra })).status).toBe(202);
    expect(memoryOutbox.map((m) => m.to)).toEqual(["x@example.net"]);
  });

  it("refuses a reserved email at verify too", async () => {
    const r = await call("POST", "/v2/owners/verify", { body: { email: `x@${env.DOMAIN}`, code: "123456" } });
    expect(r.json.error).toBe("invalid_email");
  });

  it("closes the recursive signup: an owner's own inbox cannot become a new owner's email", async () => {
    const { agent_token } = await signup("first@example.com");
    const inbox = await call("POST", "/v2/inboxes", { token: agent_token, body: {} });
    expect(inbox.status).toBe(201);
    expect(inbox.json.address).toMatch(new RegExp(`@${env.DOMAIN.replace(/\./g, "\\.")}$`));
    memoryOutbox.length = 0;

    const r = await start(inbox.json.address);
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_email");
    expect(memoryOutbox).toHaveLength(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes").first<{ n: number }>()).toEqual({ n: 0 });
  });
});

describe("rate-limit identity", () => {
  it("puts Gmail dot and +tag variants in one bucket: the 6th code request in an hour is refused", async () => {
    const variants = ["a.b+x@gmail.com", "ab@gmail.com", "A.B@googlemail.com", "a.b.+y@gmail.com", "ab+z@googlemail.com"];
    for (const email of variants) expect((await start(email)).status).toBe(202);
    expect((await start("a.b@gmail.com")).status).toBe(429);
    // Mail goes to the address as written.
    expect(memoryOutbox.map((m) => m.to)).toEqual(variants.map((v) => v.toLowerCase()));
  });

  it("drops +tag on every domain, but keeps dots outside Gmail", async () => {
    for (let i = 0; i < 5; i++) expect((await start(`a.b+t${i}@example.com`)).status).toBe(202);
    expect((await start("a.b@example.com")).status).toBe(429);
    expect((await start("ab@example.com")).status).toBe(202);
  });

  it("counts the daily cap per identity", async () => {
    const earlier = new Date(Date.now() - 2 * 3_600_000).toISOString();
    for (let i = 0; i < 10; i++) await env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('code-day:ab@gmail.com', ?)").bind(earlier).run();
    expect((await start("a.b+new@googlemail.com")).status).toBe(429);
  });

  it("stores the owner email as written", async () => {
    await signup("A.B+Shop@Gmail.com");
    const row = await env.DB.prepare("SELECT email FROM owners").first<{ email: string }>();
    expect(row!.email).toBe("a.b+shop@gmail.com");
  });
});
