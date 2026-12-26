// test/v1-search-otp.test.ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { clock } from "../src/lib/http";
import { call, signup } from "./helpers";
import { countingEnv, migratedAccount, mailTo, v1 } from "./v1-helpers";

describe("GET /api/mail/search", () => {
  it("matches q against subject and sender, from against the sender's domain, and has_otp", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { subject: "Invoice 12", from: "billing@stripe.com", text: "no code here" });
    await mailTo(a.address, { subject: "Verify", from: "noreply@mail.github.com" });
    await mailTo(a.address, { subject: "Lookalike", from: "noreply@evilgithub.com" });
    const subjects = async (q: string) => (await v1("GET", `/api/mail/search?${q}`, a.token)).json.emails.map((e: any) => e.subject);
    expect(await subjects("q=invoice")).toEqual(["Invoice 12"]);
    expect(await subjects("q=stripe")).toEqual(["Invoice 12"]);
    expect(await subjects("from=github.com")).toEqual(["Verify"]);
    expect(await subjects("from=billing@stripe.com")).toEqual(["Invoice 12"]);
    expect(await subjects("has_otp=true")).toEqual(["Lookalike", "Verify"]);
    expect(await subjects("q=%25")).toEqual([]);
    expect((await v1("GET", "/api/mail/search?q=verify", a.token)).json.count).toBe(1);
  });

  it("matches q against the visible body text too, and clamps limit to 100", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { subject: "Plain", text: "Your parcel ZX-4471 has shipped" });
    await mailTo(a.address, { subject: "Other", text: "nothing to see" });
    const r = await v1("GET", "/api/mail/search?q=zx-4471&limit=100", a.token);
    expect(r.status).toBe(200);
    expect(r.json.emails.map((e: any) => e.subject)).toEqual(["Plain"]);
    // Over the maximum is clamped to 100, as a lenient v1 client expects.
    expect((await v1("GET", "/api/mail/search?q=x&limit=101", a.token)).status).toBe(200);
  });

  it("keeps no searchable body text for an owner who discards bodies", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    const { owner_key } = await signup("owner@example.com");
    expect((await call("PUT", "/v2/settings", { token: owner_key, body: { discard_bodies: true } })).status).toBe(200);
    await mailTo(a.address, { subject: "Private", text: "my secret diagnosis is xyzzy-private" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM search_text").first<{ n: number }>())!.n).toBe(0);
    expect((await v1("GET", "/api/mail/search?q=xyzzy-private", a.token)).json.count).toBe(0);
    // The subject is still searchable: it is stored either way.
    expect((await v1("GET", "/api/mail/search?q=private", a.token)).json.count).toBe(1);
  });
});

// openapi.json: code and link are nullable, and present when nothing was found.
const NONE = { found: false, code: null, link: null };

describe("GET /api/mail/otp", () => {
  const real = { ...clock };
  afterEach(() => Object.assign(clock, real));

  it("returns the newest code, with from and since filters", async () => {
    const a = await migratedAccount();
    expect((await v1("GET", "/api/mail/otp", a.token)).json).toEqual(NONE);
    await mailTo(a.address, { from: "no-reply@github.com", text: "Your code is 111111" });
    await mailTo(a.address, { from: "no-reply@stripe.com", text: "Your code is 222222" });
    expect((await v1("GET", "/api/mail/otp", a.token)).json).toMatchObject({ found: true, code: "222222", from: "no-reply@stripe.com", sender_verified: true });
    expect((await v1("GET", "/api/mail/otp?from=github.com", a.token)).json).toMatchObject({ found: true, code: "111111" });
    expect((await v1("GET", "/api/mail/otp?from=gitlab.com", a.token)).json).toEqual(NONE);
    expect((await v1("GET", "/api/mail/otp?since=2999-01-01T00:00:00Z", a.token)).json).toEqual(NONE);
    expect((await v1("GET", "/api/mail/otp?since=yesterday", a.token)).json.code).toBe("invalid_since");
  });

  it("finds a mail with only a link, as v1 did", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "no-reply@github.com", text: "Sign in: https://github.com/login/magic?t=abc" });
    const r = (await v1("GET", "/api/mail/otp", a.token)).json;
    expect(r).toMatchObject({ found: true, code: null });
    expect(r.link).toMatch(/^https:\/\/github\.com\/login\/magic/);
  });

  it("waits up to `timeout` ms, at most 30 s, for a code to arrive", async () => {
    const a = await migratedAccount();
    let now = 0;
    let arrives = true;
    const sleeps: number[] = [];
    clock.now = () => now;
    clock.sleep = async (ms) => {
      sleeps.push(ms);
      now += ms;
      if (now === 3000 && arrives) await mailTo(a.address, { text: "Your code is 333333" });
    };
    expect((await v1("GET", "/api/mail/otp?timeout=10000", a.token)).json).toMatchObject({ found: true, code: "333333" });
    expect(sleeps).toEqual([1000, 1000, 1000]);
    sleeps.length = 0;
    now = 0;
    arrives = false;
    await env.DB.prepare("DELETE FROM extractions").run();
    expect((await v1("GET", "/api/mail/otp?timeout=999999", a.token)).json).toEqual(NONE);
    expect(sleeps.reduce((x, y) => x + y, 0)).toBe(30_000);
  });

  // A message with a code, written straight to D1: `ago` ms old, from `from`, verified or not.
  async function codeMail(a: { inboxId: string }, o: { id: string; ago: number; from?: string; verified?: boolean; code?: string | null }) {
    const from = o.from ?? "no-reply@github.com";
    const domain = from.slice(from.indexOf("@") + 1);
    await env.DB.batch([
      env.DB
        .prepare("INSERT INTO messages (id, inbox_id, received_at, from_address, subject, sender_domain, sender_site, thread_id, size_bytes, flags_json, body_retained, sender_verified) VALUES (?, ?, ?, ?, 's', ?, ?, 'th_x', 1, '[]', 0, ?)")
        .bind(o.id, a.inboxId, new Date(Date.now() - o.ago).toISOString(), from, domain, domain.split(".").slice(-2).join("."), o.verified === false ? 0 : 1),
      ...(o.code === null ? [] : [env.DB.prepare("INSERT INTO extractions (id, message_id, kind, value, rank) VALUES (?, ?, 'code', ?, 1)").bind(`ex_${o.id.slice(3)}`, o.id, o.code ?? "424242")]),
    ]);
  }

  it("without since, looks only at the newest 50 messages of the last 24 hours", async () => {
    const a = await migratedAccount();
    await codeMail(a, { id: "em_old0000000000000", ago: 25 * 3_600_000, code: "111111" });
    expect((await v1("GET", "/api/mail/otp", a.token)).json).toEqual(NONE);
    // An explicit since reaches back further.
    expect((await v1("GET", `/api/mail/otp?since=${new Date(Date.now() - 26 * 3_600_000).toISOString()}`, a.token)).json.code).toBe("111111");
    await codeMail(a, { id: "em_new0000000000000", ago: 60_000, code: "222222" });
    for (let i = 0; i < 50; i++) await codeMail(a, { id: `em_nocode${String(i).padStart(10, "0")}`, ago: 1000 - i, code: null });
    // Behind 50 newer messages without a code: not found.
    expect((await v1("GET", "/api/mail/otp", a.token)).json).toEqual(NONE);
  });

  it("with from, returns only mail whose verified sender is on that site", async () => {
    const a = await migratedAccount();
    await codeMail(a, { id: "em_real000000000000", ago: 60_000, from: "no-reply@github.com", code: "111111" });
    await codeMail(a, { id: "em_fake000000000000", ago: 1000, from: "no-reply@github.com", verified: false, code: "999999" });
    expect((await v1("GET", "/api/mail/otp?from=github.com", a.token)).json).toMatchObject({ found: true, code: "111111", sender_verified: true });
    expect((await v1("GET", "/api/mail/otp?from=no-reply@github.com", a.token)).json).toMatchObject({ code: "111111" });
    // Without from, v1's behaviour: the newest code, verified or not, says so.
    expect((await v1("GET", "/api/mail/otp", a.token)).json).toMatchObject({ code: "999999", sender_verified: false });
  });

  it("backs off while waiting, staying under 50 D1 calls for a 30 s wait", async () => {
    const a = await migratedAccount();
    let now = 0;
    clock.now = () => now;
    clock.sleep = async (ms) => {
      now += ms;
    };
    const { env: counted, n } = countingEnv();
    expect((await v1("GET", "/api/mail/otp?timeout=30000", a.token, undefined, counted)).json).toEqual(NONE);
    expect(n.d1Calls).toBeLessThan(50);
  });
});
