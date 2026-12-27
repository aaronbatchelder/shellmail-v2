// test/v1-account.test.ts
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { migratedAccount, mailTo, v1 } from "./v1-helpers";

beforeEach(() => {
  memoryOutbox.length = 0;
});
afterEach(() => vi.restoreAllMocks());

const tokenIn = (text: string) => /\b(sm_[a-z2-7]{32})\b/.exec(text)?.[1];

describe("POST /api/addresses", () => {
  it("is gone, and says how to upgrade", async () => {
    const r = await call("POST", "/api/addresses", { body: { local: "my-agent", recovery_email: "you@example.com" } });
    expect(r.status).toBe(410);
    expect(r.json).toMatchObject({ code: "gone", next_step: "Upgrade with: npx shellmail@2 setup" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("POST /api/recover", () => {
  const recover = (address: string, recovery_email: string) => call("POST", "/api/recover", { body: { address, recovery_email } });

  it("emails a new token that replaces the old one only when first used, and keeps the mail", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await mailTo(a.address);
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    const r = await recover(a.address, "Owner@Example.com");
    expect(r.status).toBe(200);
    expect(r.text).not.toMatch(/sm_/);
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0]!.to).toBe("owner@example.com");
    expect(memoryOutbox[0]!.text).toMatch(/keeps working until/i);
    const fresh = tokenIn(memoryOutbox[0]!.text)!;
    // A recover request alone (anyone can make one) revokes nothing.
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(200);
    const mail = await v1("GET", "/api/mail", fresh);
    expect(mail.json).toMatchObject({ address: a.address });
    expect(mail.json.emails).toHaveLength(1);
    // The first use of the new token retires the old one and moves the address and webhook to it.
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(401);
    expect((await v1("GET", "/api/webhook", fresh)).json.url).toBe("https://hooks.example.com/a");
    expect((await v1("GET", "/api/auth/status", fresh)).json).toMatchObject({ plan: "free", daily_limit: 10 });
  });

  it("carries a sending suspension to the replacement token, even one set after the request", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    const suspend = () => env.DB.prepare("UPDATE tokens SET send_suspended_at = '2026-12-01T00:00:00.000Z' WHERE id = ?").bind(a.tokenId).run();
    await suspend();
    await recover(a.address, "owner@example.com");
    const fresh = tokenIn(memoryOutbox[0]!.text)!;
    const sendAs = (t: string) => v1("POST", "/api/mail/send", t, { to: "user@example.com", subject: "s", body_text: "b" });
    expect((await sendAs(fresh)).json.code).toBe("send_suspended");
    expect((await v1("GET", "/api/auth/status", fresh)).json.authentication.send_suspended).toBe(true);
    // Suspended after the request, before the replacement's first use: still carried.
    const b = await migratedAccount({ email: "other@example.com", local: "other" });
    memoryOutbox.length = 0;
    await recover(b.address, "other@example.com");
    const freshB = tokenIn(memoryOutbox[0]!.text)!;
    await env.DB.prepare("UPDATE tokens SET send_suspended_at = '2026-12-01T00:00:00.000Z' WHERE id = ?").bind(b.tokenId).run();
    expect((await sendAs(freshB)).json.code).toBe("send_suspended");
  });

  it("carries the old token's sends to the replacement: its daily quota and later bounces", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    const sendAs = (t: string) => v1("POST", "/api/mail/send", t, { to: "user@example.com", subject: "s", body_text: "b" });
    for (let i = 0; i < 3; i++) expect((await sendAs(a.token)).status).toBe(201);
    await recover(a.address, "owner@example.com");
    const fresh = tokenIn(memoryOutbox.at(-1)!.text)!;
    expect((await v1("GET", "/api/auth/status", fresh)).json.sent_today).toBe(3);
    const freshId = (await env.DB.prepare("SELECT id FROM tokens WHERE revoked_at IS NULL").first<string>("id"))!;
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sent_messages WHERE token_id = ?").bind(freshId).first<number>("n")).toBe(3);
  });

  it("keeps only the newest pending replacement", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await recover(a.address, "owner@example.com");
    await recover(a.address, "owner@example.com");
    const [first, second] = memoryOutbox.map((m) => tokenIn(m.text)!);
    expect((await v1("GET", "/api/mail", first!)).status).toBe(401);
    expect((await v1("GET", "/api/mail", second!)).status).toBe(200);
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(401);
  });

  it("never mails a recovery address on a ShellMail domain", async () => {
    const a = await migratedAccount({ email: "agent@shellmail.test" });
    const r = await recover(a.address, "agent@shellmail.test");
    expect(r.status).toBe(200);
    expect(memoryOutbox).toEqual([]);
  });

  it("spends the shared owner-mail budget, and says so when it is gone", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    const r = await call("POST", "/api/recover", { body: { address: a.address, recovery_email: "owner@example.com" }, env: { OWNER_MAIL_DAILY_CAP: "0" } as never });
    expect(r.status).toBe(503);
    expect(memoryOutbox).toEqual([]);
  });

  it("keys its rate limits by HMAC digests, never the raw address or IP", async () => {
    const a = await migratedAccount();
    await call("POST", "/api/recover", { body: { address: a.address, recovery_email: "x@example.com" }, ip: "203.0.113.9" });
    const keys = (await env.DB.prepare("SELECT key FROM rate_events").all<{ key: string }>()).results.map((k) => k.key).join(" ");
    expect(keys).toMatch(/recover/);
    expect(keys).not.toContain(a.address);
    expect(keys).not.toContain("203.0.113");
  });

  it("answers the same and sends nothing when nothing matches", async () => {
    const a = await migratedAccount();
    const ok = await recover(a.address, "owner@example.com");
    memoryOutbox.length = 0;
    for (const [address, email] of [[a.address, "someone@else.com"], ["nobody@shellmail.test", "owner@example.com"]]) {
      const r = await recover(address!, email!);
      expect([r.status, r.json]).toEqual([ok.status, ok.json]);
    }
    expect(memoryOutbox).toEqual([]);
  });

  it("serves only addresses migrated from v1", async () => {
    const { owner_key } = await signup("owner@example.com");
    const t = (await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full", address: "new-agent" } })).json;
    memoryOutbox.length = 0;
    await recover(t.address, "owner@example.com");
    expect(memoryOutbox).toEqual([]);
  });

  it("is limited per network too: 40 an hour from one /24, however many /32s", async () => {
    const at = (i: number, ip: string) => call("POST", "/api/recover", { ip, body: { address: `n${i}@shellmail.test`, recovery_email: "x@example.com" } });
    for (let i = 0; i < 40; i++) {
      await env.DB.prepare("DELETE FROM rate_events WHERE key = 'recover-miss'").run();
      expect((await at(i, `203.0.113.${i}`)).status, `request ${i}`).toBe(200);
    }
    expect((await at(40, "203.0.113.200")).status).toBe(429);
  });

  it("stops for everyone, match or not, after 20 requests a day that matched nothing", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    for (let i = 0; i < 20; i++) {
      const r = await call("POST", "/api/recover", { ip: `198.51.${i}.1`, body: { address: `n${i}@shellmail.test`, recovery_email: "x@example.com" } });
      expect(r.status, `miss ${i}`).toBe(200);
    }
    memoryOutbox.length = 0;
    const budget = (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'owner-mail'").first<{ n: number }>())!.n;
    const r = await call("POST", "/api/recover", { ip: "192.0.2.1", body: { address: a.address, recovery_email: "owner@example.com" } });
    expect([r.status, r.json.code]).toEqual([503, "recover_busy"]);
    expect(memoryOutbox).toEqual([]);
    // A refused request spends no owner-mail budget.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = 'owner-mail'").first<{ n: number }>())!.n).toBe(budget);
  });

  it("is limited to 3 tries per address an hour", async () => {
    const a = await migratedAccount();
    for (let i = 0; i < 3; i++) expect((await recover(a.address, "x@example.com")).status).toBe(200);
    expect((await recover(a.address, "x@example.com")).status).toBe(429);
  });
});

describe("DELETE /api/addresses/me", () => {
  it("destroys the mail, revokes the token, keeps the address from reuse, and records it for rollback", async () => {
    const a = await migratedAccount();
    await mailTo(a.address);
    const r = await v1("DELETE", "/api/addresses/me", a.token);
    expect(r.json).toEqual({ ok: true, deleted: true, address: a.address });
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(401);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())!.n).toBe(0);
    expect((await env.MAIL.list()).objects).toEqual([]);
    expect((await env.DB.prepare("SELECT kind, ref FROM v1_deletions").all()).results).toEqual([{ kind: "address", ref: a.address }]);
    expect((await mailTo(a.address)).rejected).not.toBeNull();
  });

  // The token is revoked first, so the caller can't retry: the address must already have stopped taking mail.
  it("ends the address with the token, even if the purge's own first statement fails", async () => {
    const a = await migratedAccount();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const purgeExpire = "UPDATE inboxes SET expires_at = ?1 WHERE id = ?2 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)";
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      const st = prepare(sql);
      if (sql !== purgeExpire) return st;
      const bind = st.bind.bind(st);
      st.bind = (...args: unknown[]) => Object.assign(bind(...args), { run: () => Promise.reject(new Error("d1 down")) });
      return st;
    });
    expect((await v1("DELETE", "/api/addresses/me", a.token)).status).toBe(500);
    vi.restoreAllMocks();
    expect((await mailTo(a.address)).rejected).not.toBeNull();
  });
});

describe("/api/auth", () => {
  it("reports the plan and limit", async () => {
    const a = await migratedAccount({ plan: "shell" });
    expect((await v1("GET", "/api/auth/status", a.token)).json).toEqual({
      address: a.address, plan: "shell", daily_limit: 50, sent_today: 0,
      authentication: { recovery_email_verified: false, send_suspended: false },
    });
  });

  it("raises free to shell after the recovery email is verified", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    expect((await v1("POST", "/api/auth/verify-recovery/request", a.token, { recovery_email: "wrong@example.com" })).status).toBe(202);
    expect(memoryOutbox).toEqual([]);
    await v1("POST", "/api/auth/verify-recovery/request", a.token, { recovery_email: "owner@example.com" });
    const code = /\b(\d{6})\b/.exec(memoryOutbox[0]!.text)![1]!;
    expect((await v1("POST", "/api/auth/verify-recovery/confirm", a.token, { code: code === "000000" ? "000001" : "000000" })).json.code).toBe("invalid_code");
    expect((await v1("POST", "/api/auth/verify-recovery/confirm", a.token, { code })).json).toEqual({ ok: true, plan: "shell", daily_limit: 50 });
    expect((await v1("GET", "/api/auth/status", a.token)).json.authentication.recovery_email_verified).toBe(true);
  });

  it("stores the plan-check code before mailing it, so a code that could not be stored is never sent", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    const DB = new Proxy(env.DB, {
      get(t, k) {
        if (k === "prepare") return (sql: string) => {
          if (sql.startsWith("INSERT INTO owner_codes")) throw new Error("write failed");
          return t.prepare(sql);
        };
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await v1("POST", "/api/auth/verify-recovery/request", a.token, { recovery_email: "owner@example.com" }, { DB });
    expect(r.status).toBe(202);
    expect(memoryOutbox).toEqual([]);
  });

  it("does not let a plan-check code work as an owner code", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await v1("POST", "/api/auth/verify-recovery/request", a.token, { recovery_email: "owner@example.com" });
    const code = /\b(\d{6})\b/.exec(memoryOutbox[0]!.text)![1]!;
    expect((await call("POST", "/v2/owners/verify", { body: { email: "owner@example.com", code } })).json.error).toBe("invalid_code");
  });

  it("gives a migrated owner an owner key through the normal signup, without a new agent token", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await call("POST", "/v2/owners", { body: { email: "owner@example.com" } });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1]!;
    const r = await call("POST", "/v2/owners/verify", { body: { email: "owner@example.com", code } });
    expect(r.json.owner_key).toMatch(/^smo_/);
    expect(r.json.agent_token).toBeUndefined();
    const tokens = (await call("GET", "/v2/tokens", { token: r.json.owner_key })).json.tokens;
    expect(tokens).toMatchObject([{ id: a.tokenId, profile: "full", send_quota_daily: 10 }]);
  });
});
