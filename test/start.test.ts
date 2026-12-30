// test/start.test.ts — POST /v2/start and POST /v2/start/poll (proposal 5.3, 5.7; section 7 tests 7, 12, 19).
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { USER_CODE_ALPHABET } from "../src/start";
import { callWith, captureMetrics } from "./metrics-helpers";
import { call } from "./helpers";
import { poll, start } from "./start-helpers";

const HOUR = 3_600_000;
const count = async (sql: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).first<{ n: number }>())!.n;

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => vi.restoreAllMocks());

describe("POST /v2/start", () => {
  it("issues a session, a verify link on this origin and a 1 h demo inbox on TRY_DOMAIN", async () => {
    const r = await start({ client: "mcp/2.0.1" });
    expect(r.status).toBe(201);
    const j = r.json;
    expect(j.session_secret).toMatch(/^sms_[a-z2-7]{32}$/);
    expect(j.user_code).toMatch(new RegExp(`^[${USER_CODE_ALPHABET}]{4}-[${USER_CODE_ALPHABET}]{4}$`));
    // The link carries no code: the human types the code on the page.
    expect(j.verify_url).toMatch(/^https:\/\/shellmail\.test\/go\/[a-z2-7]{32}$/);
    expect(j.message).toContain("only to your own human");
    expect(Date.parse(j.expires_at) - Date.now()).toBeGreaterThan(71.9 * HOUR);
    expect(j.poll_interval_s).toBe(2);
    expect(j.demo.agent_token).toMatch(/^sma_[a-z2-7]{32}$/);
    expect(j.demo.address).toMatch(/^[a-z2-7]{10}@shellmail-try\.test$/);
    expect(Date.parse(j.demo.expires_at) - Date.now()).toBeLessThanOrEqual(HOUR);
    expect(j.message).toContain("verify_url");

    // The demo token sees its inbox.
    const list = await call("GET", "/v2/inboxes", { token: j.demo.agent_token });
    expect(list.json.inboxes).toMatchObject([{ inbox_id: j.demo.inbox_id, address: j.demo.address }]);

    const owner = await env.DB.prepare("SELECT email, tier, unclaimed_expires_at, origin_client, settings_json FROM owners WHERE id <> 'own_detached'").first<any>();
    expect(owner.email).toMatch(/^unclaimed\+own_[a-z2-7]{16}@unclaimed\.invalid$/);
    expect(owner.tier).toBe("unclaimed");
    expect(owner.unclaimed_expires_at).toBe(j.expires_at);
    expect(owner.origin_client).toBe("mcp/2.0.1");
    expect(JSON.parse(owner.settings_json)).toMatchObject({ default_ttl: "1h", max_ttl: "1h", allow_keep: false, discard_bodies: true });
    // Nothing secret or raw is stored.
    const session = await env.DB.prepare("SELECT * FROM start_sessions").first<any>();
    expect(JSON.stringify(session)).not.toContain(j.session_secret);
    expect(session.user_code).toBe(j.user_code.replace("-", ""));
    expect(session.status).toBe("pending");
    expect(memoryOutbox).toHaveLength(0);
  });

  it("never returns an owner key", async () => {
    const r = await start({ email: "human@example.com" });
    expect(r.text).not.toMatch(/smo_/);
    expect((await poll(r.json.session_secret)).text).not.toMatch(/smo_/);
  });

  it("still issues a session without TRY_DOMAIN, and without a demo when asked", async () => {
    const off = await start({}, { env: { TRY_DOMAIN: undefined } });
    expect(off.status).toBe(201);
    expect(off.json.demo).toBeNull();
    expect(off.json.message).not.toContain("demo");
    const no = await start({ demo: false }, { ip: "203.0.113.9" });
    expect(no.json.demo).toBeNull();
    expect(await count("inboxes")).toBe(0);
    expect((await start({ demo: "yes" })).json.error).toBe("invalid_demo");
  });

  it("refuses a TRY_DOMAIN that is not a registrable domain apart from DOMAIN", async () => {
    for (const TRY_DOMAIN of ["try.shellmail.test", "shellmail.test", "test", "not a domain"]) {
      expect((await start({}, { env: { TRY_DOMAIN }, ip: `198.51.100.${TRY_DOMAIN.length}` })).json.demo, TRY_DOMAIN).toBeNull();
    }
    // A sibling of a DOMAIN that is itself a subdomain shares its registrable domain too.
    const sibling = { DOMAIN: "v2.shellmail.test", TRY_DOMAIN: "try.shellmail.test" };
    expect((await start({}, { env: sibling, ip: "198.51.100.99" })).json.demo).toBeNull();
  });

  it("ignores an email from the agent, and TRY_DOMAIN is reserved as an owner email", async () => {
    const live = { TRY_DOMAIN: "shellmail-try.io" };
    for (const email of ["x@shellmail-try.io", "x@a.shellmail-try.io"]) {
      expect((await call("POST", "/v2/owners", { body: { email }, env: live })).json.error, email).toBe("invalid_email");
    }
    expect((await start({ email: "Human@Example.com" }, { ip: "203.0.113.1" })).status).toBe(201);
    expect(await env.DB.prepare("SELECT email FROM start_sessions").first<string | null>("email")).toBeNull();
    expect(memoryOutbox).toHaveLength(0);
  });

  it("keeps a client only in the strict channel/version form", async () => {
    await start({ client: "<b>Your Bank</b>" }, { ip: "203.0.113.1" });
    await callWith("POST", "/v2/start", { body: {}, headers: { "CF-Connecting-IP": "203.0.113.2", "ShellMail-Client": "cli/2.0.0" } });
    const rows = (await env.DB.prepare("SELECT client FROM start_sessions ORDER BY created_at, rowid").all<{ client: string | null }>()).results;
    expect(rows.map((r) => r.client)).toEqual([null, "cli/2.0.0"]);
  });

  it("counts start_created and demo_issued by client channel", async () => {
    const m = captureMetrics();
    await start({ client: "mcp/2.0.1" });
    await start({ demo: false }, { ip: "203.0.113.1" });
    expect(m.of("start_funnel")).toEqual([["start_created", "mcp"], ["demo_issued", "mcp"], ["start_created", "none"]]);
  });
});

describe("POST /v2/start limits", () => {
  // Testers share an office or home network: a few restarts must not lock them out for the hour.
  it("allows 10 an hour per /64, then 429 saying when to retry; the next /64 is a new bucket", async () => {
    for (let i = 1; i <= 10; i++) expect((await start({}, { ip: `2001:db8:1:1::${i}` })).status, String(i)).toBe(201);
    const r = await start({}, { ip: "2001:db8:1:1::ffff" });
    expect([r.status, r.json.error]).toEqual([429, "rate_limited"]);
    // The oldest of the ten leaves the window in just under an hour.
    expect(r.json.retry_after_s).toBeGreaterThan(3500);
    expect(r.json.retry_after_s).toBeLessThanOrEqual(3600);
    expect(r.json.next_step).toMatch(/^Wait 60 minutes \(until \d{2}:\d{2} UTC\), then start a new session \(POST \/v2\/start\)\./);
    expect((await start({}, { ip: "2001:db8:1:2::1" })).status).toBe(201);
  });

  it("names the minutes left when the hour is nearly over", async () => {
    const ip = "198.51.100.8";
    for (let i = 0; i < 10; i++) await start({}, { ip });
    // As if the first of them was 50 minutes ago.
    await env.DB.prepare("UPDATE rate_events SET ts = ? WHERE rowid = (SELECT MIN(rowid) FROM rate_events WHERE key LIKE 'start-ip:%')")
      .bind(new Date(Date.now() - 50 * 60_000).toISOString()).run();
    const r = await start({}, { ip });
    expect(r.json.next_step).toMatch(/^Wait 10 minutes/);
    expect(r.json.retry_after_s).toBeLessThanOrEqual(600);
  });

  it("allows 20 a day per narrow bucket, then says to wait for the day's window", async () => {
    const ip = "198.51.100.7";
    const earlier = new Date(Date.now() - 2 * HOUR).toISOString();
    for (let i = 0; i < 10; i++) expect((await start({}, { ip })).status).toBe(201);
    // Ten more, as if from earlier hours.
    await env.DB.prepare("UPDATE rate_events SET ts = ? WHERE key LIKE 'start-ip:%'").bind(earlier).run();
    for (let i = 0; i < 10; i++) expect((await start({}, { ip })).status).toBe(201);
    await env.DB.prepare("UPDATE rate_events SET ts = ? WHERE key LIKE 'start-ip:%'").bind(earlier).run();
    const r = await start({}, { ip });
    expect(r.status).toBe(429);
    expect(r.json.next_step).toMatch(/^Wait \d+ hours? \(until \d{2}:\d{2} UTC\)/);
    expect(r.json.retry_after_s).toBeGreaterThan(3600);
  });

  it("allows 30 a day per /48: the 31st from a fresh /64 is refused", async () => {
    for (let i = 1; i <= 30; i++) expect((await start({}, { ip: `2001:db8:7:${i.toString(16)}::1` })).status, String(i)).toBe(201);
    expect((await start({}, { ip: "2001:db8:7:ff::1" })).status).toBe(429);
    expect((await start({}, { ip: "2001:db8:8::1" })).status).toBe(201);
  });

  it("past the global demo cap, still issues the session with demo null", async () => {
    const cap = { START_DEMO_DAILY_CAP: "2" };
    const demos = [];
    for (let i = 1; i <= 3; i++) demos.push((await start({}, { ip: `203.0.113.${i}`, env: cap })).json.demo);
    expect(demos.map((d) => d !== null)).toEqual([true, true, false]);
    expect(await count("start_sessions")).toBe(3);
  });

  it("keys rate events by HMAC digests, never the raw IP", async () => {
    await start({}, { ip: "2001:db8:abcd:12::99" });
    const keys = (await env.DB.prepare("SELECT key FROM rate_events").all<{ key: string }>()).results.map((r) => r.key);
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(k).not.toMatch(/2001|db8|abcd/);
    const bucket = await env.DB.prepare("SELECT ip_bucket FROM start_sessions").first<string>("ip_bucket");
    expect(bucket).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("POST /v2/start/poll", () => {
  it("is pending until approved", async () => {
    const s = (await start()).json;
    const r = await poll(s.session_secret);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ status: "pending", expires_at: s.expires_at, verify_url: s.verify_url, poll_interval_s: 2 });
  });

  it("answers 410 session_expired past 72 hours, once marking the session expired", async () => {
    const m = captureMetrics();
    const s = (await start()).json;
    await env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(new Date(Date.now() - 1000).toISOString()).run();
    for (let i = 0; i < 2; i++) {
      const r = await poll(s.session_secret);
      expect([r.status, r.json.error]).toEqual([410, "session_expired"]);
      expect(r.json.next_step).toBe("Start a new session (POST /v2/start).");
    }
    expect(await env.DB.prepare("SELECT status FROM start_sessions").first<string>("status")).toBe("expired");
    expect(m.of("start_funnel").filter(([step]) => step === "expired_unapproved")).toHaveLength(1);
  });

  it("answers 410 for an unknown secret, and 400 for one that is not a secret", async () => {
    expect((await poll(`sms_${"a".repeat(32)}`)).json.error).toBe("session_expired");
    for (const bad of ["", "sma_x", `sms_${"A".repeat(32)}`]) expect((await poll(bad)).json.error, bad).toBe("invalid_session_secret");
  });

  it("allows 120 polls a minute per session", async () => {
    const s = (await start()).json;
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120) INSERT INTO rate_events (key, ts) SELECT 'poll:' || (SELECT id FROM start_sessions), ? FROM n")
      .bind(new Date().toISOString()).run();
    expect((await poll(s.session_secret)).json.error).toBe("rate_limited");
  });

  it("long-polls up to `wait` seconds", async () => {
    const { clock } = await import("../src/lib/http");
    const real = { ...clock };
    let now = 0;
    clock.now = () => now;
    clock.sleep = async (ms) => { now += ms; };
    try {
      const s = (await start()).json;
      const r = await call("POST", "/v2/start/poll", { body: { session_secret: s.session_secret, wait: 10 } });
      expect(r.json.status).toBe("pending");
      expect(now).toBe(10_000);
    } finally {
      Object.assign(clock, real);
    }
  });

  it("caps a long-poll at 50 seconds, under the 60 s many MCP clients allow a call", async () => {
    const { clock } = await import("../src/lib/http");
    const real = { ...clock };
    let now = 0;
    clock.now = () => now;
    clock.sleep = async (ms) => { now += ms; };
    try {
      const s = (await start()).json;
      const r = await call("POST", "/v2/start/poll", { body: { session_secret: s.session_secret, wait: 60 } });
      expect(r.json.status).toBe("pending");
      expect(now).toBe(50_000);
    } finally {
      Object.assign(clock, real);
    }
  });
});
