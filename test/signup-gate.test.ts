// test/signup-gate.test.ts — the owner-signup gate (proposal 5.1).
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { ipPrefixes, rateIdentity } from "../src/lib/ratekeys";
import { turnstile } from "../src/turnstile";
import { call, emailKey, signup } from "./helpers";

const start = (email: string, opts: Parameters<typeof call>[2] = {}) => call("POST", "/v2/owners", { ...opts, body: { email } });
const rateRows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events").first<{ n: number }>())!.n;

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => { vi.restoreAllMocks(); });
const keys = async () => (await env.DB.prepare("SELECT key FROM rate_events").all<{ key: string }>()).results.map((r) => r.key);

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
    "a@printer.local",
    "a@abcdefghijklmnop.onion",
    "a@corp.internal",
    "a@4.3.2.1.in-addr.arpa",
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
    const inbox = await call("POST", "/v2/inboxes", { token: agent_token, body: { any_sender: true } });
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
    const key = await emailKey("code-day", "ab@gmail.com");
    for (let i = 0; i < 10; i++) await env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").bind(key, earlier).run();
    expect((await start("a.b+new@googlemail.com")).status).toBe(429);
  });

  it.each([
    ["+x@example.com", "+x@example.com"],
    ["+y@example.com", "+y@example.com"],
    ["+x@gmail.com", "+x@gmail.com"],
    ["+x.y@googlemail.com", "+xy@gmail.com"],
    ["a+b+c@gmail.com", "a@gmail.com"],
    ["a.b+@example.com", "a.b@example.com"],
  ])("keeps a local part that starts with '+' (%s)", (email, identity) => {
    expect(rateIdentity(email)).toBe(identity);
  });

  it("stores no email or identity in rate_events keys", async () => {
    await start("a.b+shop@gmail.com");
    await start("someone@example.com");
    const all = await keys();
    for (const k of all.filter((k) => /^code(-day)?:/.test(k))) expect(k).toMatch(/^code(-day)?:[0-9a-f]{64}$/);
    for (const part of ["gmail", "example", "someone", "ab@", "a.b"]) expect(all.join("\n")).not.toContain(part);
  });

  it("stores the owner email as written", async () => {
    await signup("A.B+Shop@Gmail.com");
    const row = await env.DB.prepare("SELECT email FROM owners WHERE id <> 'own_detached'").first<{ email: string }>();
    expect(row!.email).toBe("a.b+shop@gmail.com");
  });
});

describe("IP prefixes", () => {
  it.each([
    ["1.2.3.4", "4/32:1.2.3.4", "4/24:1.2.3"],
    ["::ffff:1.2.3.4", "4/32:1.2.3.4", "4/24:1.2.3"],
    ["2001:db8:1:2::1", "6/64:2001:db8:1:2", "6/48:2001:db8:1"],
    ["2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd", "6/64:2001:db8:1:2", "6/48:2001:db8:1"],
    ["::1", "6/64:0:0:0:0", "6/48:0:0:0"],
    ["2001:db8::", "6/64:2001:db8:0:0", "6/48:2001:db8:0"],
    ["fe80::1%eth0", "6/64:fe80:0:0:0", "6/48:fe80:0:0"],
    ["2001:db8:1:2:3:4:1.2.3.4", "6/64:2001:db8:1:2", "6/48:2001:db8:1"],
  ])("%s", (ip, narrow, wide) => {
    expect(ipPrefixes(ip)).toEqual({ narrow, wide });
  });

  it.each(["unknown", "", "1.2.3", "999.1.1.1", "1:2:3:4:5:6:7:8:9", "1::2::3", "g::1"])("treats %j as its own bucket", (ip) => {
    expect(ipPrefixes(ip)).toEqual({ narrow: `?:${ip}`, wide: `?:${ip}` });
  });
});

describe("IP buckets", () => {
  // Every IP key is a bare digest; and no key holds an IP or its prefix in any spelling (digests have no ':' or '.').
  const noIpIn = async (ips: string[]) => {
    const all = await keys();
    for (const k of all.filter((k) => /^(code|verify)-(ip|net):/.test(k))) expect(k).toMatch(/^(code|verify)-(ip|net):[0-9a-f]{64}$/);
    const text = all.join("\n");
    for (const ip of ips) {
      const { narrow, wide } = ipPrefixes(ip);
      for (const part of [ip, narrow.slice(5), wide.slice(5)]) expect(text).not.toContain(part);
    }
  };

  it("share one code bucket across an IPv6 /64, and store no part of the IP", async () => {
    const ips = ["2001:db8:aaaa:bbbb::1", "2001:db8:aaaa:bbbb:ffff::2"];
    for (let i = 0; i < 20; i++) expect((await start(`v6-${i}@example.com`, { ip: ips[i % 2] })).status).toBe(202);
    expect((await start("v6-last@example.com", { ip: "2001:db8:aaaa:bbbb:1234::3" })).status).toBe(429);
    expect((await start("v6-next@example.com", { ip: "2001:db8:aaaa:cccc::1" })).status).toBe(202);
    await noIpIn([...ips, "2001:db8:aaaa:bbbb:1234::3", "2001:db8:aaaa:cccc::1"]);
  });

  // These send more than the daily owner-mail budget, which is tested on its own below.
  const roomy = { OWNER_MAIL_DAILY_CAP: "1000" };

  it("share a wide code bucket across an IPv6 /48 (80 an hour)", async () => {
    const ips: string[] = [];
    for (let i = 0; i < 80; i++) {
      const ip = `2001:db8:cafe:${(i + 1).toString(16)}::1`;
      ips.push(ip);
      expect((await start(`w${i}@example.com`, { ip, env: roomy })).status).toBe(202);
    }
    const blocked = await start("w-last@example.com", { ip: "2001:db8:cafe:ffff::1", env: roomy });
    expect(blocked.status).toBe(429);
    expect(blocked.json.error).toBe("rate_limited");
    expect((await start("w-other@example.com", { ip: "2001:db8:beef::1", env: roomy })).status).toBe(202);
    await noIpIn([...ips, "2001:db8:cafe:ffff::1", "2001:db8:beef::1"]);
  });

  it("share a wide code bucket across an IPv4 /24, and keep /32s apart", async () => {
    for (let i = 0; i < 20; i++) await start(`a${i}@example.com`, { ip: "198.51.100.7" });
    expect((await start("a-last@example.com", { ip: "198.51.100.7" })).status).toBe(429);
    expect((await start("b@example.com", { ip: "198.51.100.8" })).status).toBe(202);
    for (let i = 2; i < 61; i++) await start(`c${i}@example.com`, { ip: `198.51.100.${i + 10}` });
    expect((await start("c-last@example.com", { ip: "198.51.100.250", env: roomy })).status).toBe(429);
    expect((await start("d@example.com", { ip: "198.51.101.1", env: roomy })).status).toBe(202);
    await noIpIn(["198.51.100.7", "198.51.100.250", "198.51.101.1"]);
  });

  it("share verify buckets across an IPv6 /64 (30 an hour) and /48 (120 an hour)", async () => {
    const verify = (ip: string) => call("POST", "/v2/owners/verify", { ip, body: { email: "x@example.com", code: "000000" } });
    for (let i = 0; i < 30; i++) expect((await verify(`2001:db8:9:1::${i + 1}`)).status).toBe(400);
    expect((await verify("2001:db8:9:1::ff")).status).toBe(429);
    for (let i = 2; i < 92; i++) expect((await verify(`2001:db8:9:${i}::1`)).status).toBe(400);
    expect((await verify("2001:db8:9:ffff::1")).status).toBe(429);
    expect((await verify("2001:db8:8::1")).status).toBe(400);
    await noIpIn(["2001:db8:9:1::ff", "2001:db8:9:ffff::1"]);
  });

  it("key buckets by RATE_KEY_SECRET", async () => {
    await start("s1@example.com", { ip: "203.0.113.9", env: { RATE_KEY_SECRET: "one" } });
    await start("s2@example.com", { ip: "203.0.113.9", env: { RATE_KEY_SECRET: "two" } });
    const ipKeys = (await keys()).filter((k) => k.startsWith("code-ip:"));
    expect(new Set(ipKeys).size).toBe(2);
  });

  it("fall back to a fixed key without RATE_KEY_SECRET, warning without the IP", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await start("f1@example.com", { ip: "203.0.113.10", env: { RATE_KEY_SECRET: undefined } });
    const b = await start("f2@example.com", { ip: "203.0.113.10", env: { RATE_KEY_SECRET: "" } });
    expect([a.status, b.status]).toEqual([202, 202]);
    const ipKeys = (await keys()).filter((k) => k.startsWith("code-ip:"));
    expect(new Set(ipKeys).size).toBe(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("203.0.113");
    await noIpIn(["203.0.113.10"]);
  });
});

describe("owner-mail budget", () => {
  const ipFor = (i: number) => `10.${i}.0.1`;
  const seed = (n: number, ts: string) =>
    env.DB.prepare("WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ?) INSERT INTO rate_events (key, ts) SELECT 'owner-mail', ? FROM s").bind(n, ts).run();

  it("refuses the 81st code mail in a day with 503 mailer_busy; the mailer saw exactly 80", async () => {
    for (let i = 0; i < 80; i++) expect((await start(`m${i}@example.com`, { ip: ipFor(i) })).status).toBe(202);
    const r = await start("m80@example.com", { ip: ipFor(80) });
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ error: "mailer_busy", retry_after_hours: 24 });
    expect(r.json.next_step).toBe("Try again in 24 hours.");
    expect(memoryOutbox).toHaveLength(80);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes WHERE email = 'm80@example.com'").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("says when the oldest mail in the window ages out, and forgets mail older than a day", async () => {
    await seed(1, new Date(Date.now() - 24 * 3_600_000 - 60_000).toISOString());
    await seed(80, new Date(Date.now() - 21.5 * 3_600_000).toISOString());
    const r = await start("late@example.com");
    expect(r.status).toBe(503);
    expect(r.json.next_step).toBe("Try again in 3 hours.");
  });

  it("after the cap is lowered below the mail already sent, says when the window is back under the new cap", async () => {
    // 10 mails 23.5 hours ago, 10 more 2 hours ago; the cap is now 5. Room returns only once the first 15 age out.
    await seed(10, new Date(Date.now() - 23.5 * 3_600_000).toISOString());
    await seed(10, new Date(Date.now() - 2 * 3_600_000).toISOString());
    const r = await start("lowered@example.com", { env: { OWNER_MAIL_DAILY_CAP: "5" } });
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ error: "mailer_busy", retry_after_hours: 22 });
  });

  it("follows OWNER_MAIL_DAILY_CAP", async () => {
    const cap = { OWNER_MAIL_DAILY_CAP: "2" };
    expect((await start("c1@example.com", { env: cap })).status).toBe(202);
    expect((await start("c2@example.com", { env: cap })).status).toBe(202);
    expect((await start("c3@example.com", { env: cap })).json.error).toBe("mailer_busy");
    expect(memoryOutbox).toHaveLength(2);
    // Invalid values fall back to the default of 80.
    for (const bad of ["", "lots", "-1", "2.5"]) expect((await start(`c-${bad}@example.com`, { env: { OWNER_MAIL_DAILY_CAP: bad } })).status).toBe(202);
  });

  it("answers recover at the cap the same for known and unknown emails, without sending", async () => {
    await signup("known@example.com");
    memoryOutbox.length = 0;
    await seed(80, new Date().toISOString());
    const known = await call("POST", "/v2/owners/recover", { body: { email: "known@example.com" } });
    const unknown = await call("POST", "/v2/owners/recover", { body: { email: "ghost@example.com" } });
    expect(known.status).toBe(503);
    expect(known.json.error).toBe("mailer_busy");
    expect([known.status, known.text]).toEqual([unknown.status, unknown.text]);
    expect(memoryOutbox).toHaveLength(0);
  });

  it("is not spent by requests refused for other reasons", async () => {
    await start(`x@${env.DOMAIN}`);
    for (let i = 0; i < 6; i++) await start("same@example.com");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'owner-mail'").first<{ n: number }>();
    expect(n!.n).toBe(5);
  });
});

describe("POST /v2/tokens limits", () => {
  const mint = (owner_key: string) => call("POST", "/v2/tokens", { token: owner_key, body: {} });

  it("refuses the 21st token in an hour with 429 rate_limited", async () => {
    const { owner_key } = await signup();
    for (let i = 0; i < 20; i++) expect((await mint(owner_key)).status).toBe(201);
    const r = await mint(owner_key);
    expect(r.status).toBe(429);
    expect(r.json.error).toBe("rate_limited");
    // Per owner: another owner is unaffected.
    expect((await mint((await signup("other@example.com")).owner_key)).status).toBe(201);
  });

  it("refuses the 51st live token with 429 too_many_tokens, and counts only live ones", async () => {
    const { owner_key } = await signup();
    const owner = (await env.DB.prepare("SELECT id FROM owners WHERE id <> 'own_detached'").first<{ id: string }>())!.id;
    // Signup made one; seed 49 more, so 50 are live.
    for (let i = 0; i < 49; i++) {
      await env.DB.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) VALUES (?, ?, ?, 'sandbox', ?)")
        .bind(`tok_seed${i}`, owner, `hash${i}`, new Date().toISOString()).run();
    }
    const r = await mint(owner_key);
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ error: "too_many_tokens", message: "This owner already has 50 live agent tokens." });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens").first<{ n: number }>())!.n).toBe(50);

    expect((await call("DELETE", "/v2/tokens/tok_seed0", { token: owner_key })).status).toBe(200);
    expect((await mint(owner_key)).status).toBe(201);
    expect((await mint(owner_key)).json.error).toBe("too_many_tokens");
  });

  it("holds the live-token cap under parallel requests", async () => {
    const { owner_key } = await signup();
    const owner = (await env.DB.prepare("SELECT id FROM owners WHERE id <> 'own_detached'").first<{ id: string }>())!.id;
    for (let i = 0; i < 45; i++) {
      await env.DB.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) VALUES (?, ?, ?, 'sandbox', ?)")
        .bind(`tok_seed${i}`, owner, `hash${i}`, new Date().toISOString()).run();
    }
    const results = await Promise.all(Array.from({ length: 10 }, () => mint(owner_key)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(4);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL").first<{ n: number }>())!.n).toBe(50);
  });
});

describe("recover and the owner-mail budget", () => {
  const mailCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'owner-mail'").first<{ n: number }>())!.n;
  const recover = (email: string, opts: Parameters<typeof call>[2] = {}) => call("POST", "/v2/owners/recover", { ...opts, body: { email } });

  it("spends one slot whether or not the account exists", async () => {
    await signup("known@example.com");
    await env.DB.prepare("DELETE FROM rate_events").run();
    memoryOutbox.length = 0;
    expect((await recover("ghost@example.com")).status).toBe(202);
    expect(await mailCount()).toBe(1);
    expect((await recover("known@example.com")).status).toBe(202);
    expect(await mailCount()).toBe(2);
    // The known account got exactly one mail: the slot is not spent twice.
    expect(memoryOutbox.map((m) => m.to)).toEqual(["known@example.com"]);
  });

  it("does not reveal existence through the next signup's answer", async () => {
    const cap = { OWNER_MAIL_DAILY_CAP: "3" };
    await signup("victim@example.com");
    const probe = async (email: string) => {
      await env.DB.prepare("DELETE FROM rate_events").run();
      await start("att1@example.com", { env: cap, ip: "10.1.1.1" });
      await start("att2@example.com", { env: cap, ip: "10.1.1.2" });
      const r = await recover(email, { env: cap, ip: "10.1.1.3" });
      const next = await start("att3@example.com", { env: cap, ip: "10.1.1.4" });
      return [r.status, next.status];
    };
    const unknown = await probe("ghost@example.com");
    const known = await probe("victim@example.com");
    expect(unknown).toEqual([202, 503]);
    expect(known).toEqual(unknown);
  });
});

describe("owner emails that only look different", () => {
  const live = { DOMAIN: "shellmail.ai" };
  it.each([
    "x@ｓｈｅｌｌｍａｉｌ.ai", // fullwidth
    "x@ſhellmail.ai", // long s
    "x@shell\u00admail.ai", // soft hyphen
    "x@a。shellmail.ai", // ideographic full stop
    "x@shellmail\u200b.ai", // zero-width space
    "x@shellmaіl.ai", // Cyrillic i
    "x@[1.2.3.4]",
    "x@[IPv6:::1]",
    "x@(c)shellmail.ai",
    "x(c)@shellmail.ai",
    "x@shellmail.ai(c)",
    "x@shellmail.ai%gmail.com",
    "x%gmail.com@shellmail.ai",
    "shellmail.ai!x@gmail.com", // UUCP bang path
    "x!y@example.com",
    "x@xn--shellmail-.ai",
    "x@-shellmail.ai",
    "x@shellmail..ai",
    "x@shellmail.ai.",
    "ab@ｇｍａｉｌ.com", // fullwidth Gmail: would dodge the rate identity
    "ａb@gmail.com",
    "x\u200b@gmail.com",
    "example.com",
    "@example.com",
  ])("refuses %j and sends nothing", async (email) => {
    const r = await start(email, { env: live });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_email");
    expect(memoryOutbox).toHaveLength(0);
  });

  it.each(["o'brien@example.com", "a.b-c_d+e@sub-1.example.co.uk", "x{y}|z~@example.org", "x@xn--bcher-kva.de"])("still accepts %j", async (email) => {
    expect((await start(email, { env: live })).status).toBe(202);
  });
});

describe("RATE_KEY_SECRET with a real mailer", () => {
  it.each([undefined, ""])("is required: without it (%j) signup and verify answer 503 and nothing is sent or stored", async (secret) => {
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetched = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetched);
    // A real mailer needs Turnstile on signup and recovery; the check itself is stubbed to pass.
    vi.spyOn(turnstile, "verify").mockResolvedValue(true);
    const hosted = { MAILER_MODE: "resend" as const, RESEND_API_KEY: "k", RATE_KEY_SECRET: secret, TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET: "secret" };
    for (const [path, body] of [["/v2/owners", { email: "h@example.com" }], ["/v2/owners/recover", { email: "h@example.com" }], ["/v2/owners/verify", { email: "h@example.com", code: "123456" }]] as const) {
      const r = await call("POST", path, { body, ip: "203.0.113.5", env: hosted });
      expect(r.status).toBe(503);
      expect(r.json).toMatchObject({ error: "rate_limit_unavailable" });
    }
    expect(fetched).not.toHaveBeenCalled();
    expect(await rateRows()).toBe(0);
    expect(JSON.stringify(logs.mock.calls)).toContain("rate_key_secret_missing");
    expect(JSON.stringify(logs.mock.calls)).not.toContain("203.0.113");
    vi.unstubAllGlobals();
  });
});
