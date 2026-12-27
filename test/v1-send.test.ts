// test/v1-send.test.ts
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryMailer, memoryOutbox } from "../src/mailer";
import { purgeInbox } from "../src/purge";
import { migratedAccount, mailTo, onlyEmailId, v1 } from "./v1-helpers";

beforeEach(() => {
  memoryOutbox.length = 0;
  memoryMailer.failNext = false;
});

const send = (token: string, body: object) => v1("POST", "/api/mail/send", token, body);
const hello = { to: "user@example.com", subject: "Hello", body_text: "Hi there!" };
// The burst limit is per minute: moving earlier sends back frees it without waiting.
const clearBurst = () => env.DB.prepare("DELETE FROM rate_events WHERE key LIKE 'send-burst:%'").run();

describe("POST /api/mail/send", () => {
  it("sends from the token's own address and returns v1's shape", async () => {
    const a = await migratedAccount();
    const r = await send(a.token, { ...hello, body_html: "<p>Hi there!</p>" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ ok: true });
    expect(r.json.id).toMatch(/^snt_[a-z2-7]{16}$/);
    expect(r.json.message_id).toBe(`<${r.json.id}@shellmail.test>`);
    expect(memoryOutbox).toEqual([
      { from: a.address, to: "user@example.com", subject: "Hello", text: "Hi there!", html: "<p>Hi there!</p>", headers: { "Message-ID": r.json.message_id } },
    ]);
    const row = await env.DB.prepare("SELECT status, provider_id FROM sent_messages WHERE id = ?").bind(r.json.id).first();
    expect(row).toEqual({ status: "sent", provider_id: "mem_1" });
  });

  it("threads a reply: defaults to and subject, sets In-Reply-To", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "person@example.org", subject: "Question" });
    const id = await onlyEmailId();
    const original = await env.DB.prepare("SELECT message_id_header, thread_id FROM messages WHERE id = ?").bind(id).first<{ message_id_header: string; thread_id: string }>();
    const r = await send(a.token, { body_text: "Answer", reply_to_id: id });
    expect(r.status).toBe(201);
    expect(memoryOutbox[0]).toMatchObject({ to: "person@example.org", subject: "Re: Question", headers: { "In-Reply-To": original!.message_id_header, References: original!.message_id_header } });
    const sent = await env.DB.prepare("SELECT thread_id, reply_to_email FROM sent_messages").first();
    expect(sent).toEqual({ thread_id: original!.thread_id, reply_to_email: id });
  });

  it("builds References from the parent's chain, and never copies a malformed id into a header", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "Person@Example.ORG", subject: "Question" });
    const id = await onlyEmailId();
    await env.DB.prepare("UPDATE messages SET message_id_header = '<p3@example.org>', in_reply_to = '<p2@example.org>', references_header = '<p1@example.org> <p2@example.org>' WHERE id = ?").bind(id).run();
    await send(a.token, { body_text: "Answer", reply_to_id: id });
    // The default recipient is lowercased like an explicit one.
    expect(memoryOutbox[0]).toMatchObject({ to: "person@example.org", headers: { "In-Reply-To": "<p3@example.org>", References: "<p1@example.org> <p2@example.org> <p3@example.org>" } });
    memoryOutbox.length = 0;
    await clearBurst();
    await env.DB.prepare("UPDATE messages SET message_id_header = '<bad id>\r\nBcc: x@y.z', references_header = 'garbage <ok@example.org>' WHERE id = ?").bind(id).run();
    await send(a.token, { body_text: "Answer", reply_to_id: id });
    const headers = memoryOutbox[0]!.headers ?? {};
    expect(headers["In-Reply-To"]).toBeUndefined();
    expect(JSON.stringify(headers)).not.toMatch(/bad id|Bcc/);
  });

  it("stops at the owner's and the server's daily caps, and at the kill switch", async () => {
    const a = await migratedAccount({ plan: "reef" });
    const as = (extra: object) => v1("POST", "/api/mail/send", a.token, hello, extra);
    expect((await as({ SEND_OWNER_DAILY_CAP: "1" })).status).toBe(201);
    await clearBurst();
    expect((await as({ SEND_OWNER_DAILY_CAP: "1" })).json.code).toBe("send_capacity_reached");
    expect((await as({ SEND_GLOBAL_DAILY_CAP: "1" })).json.code).toBe("send_capacity_reached");
    const off = await as({ SEND_DISABLED: "on" });
    expect([off.status, off.json.code]).toEqual([503, "sending_disabled"]);
    expect(memoryOutbox).toHaveLength(1);
  });

  it("validates the request", async () => {
    const a = await migratedAccount();
    expect((await send(a.token, { ...hello, to: "a@b.com, c@d.com" })).json.field).toBe("to");
    expect((await send(a.token, { ...hello, subject: "x\r\nBcc: evil@x.com" })).json.field).toBe("subject");
    expect((await send(a.token, { to: "user@example.com", subject: "s" })).json.field).toBe("body_text");
    expect((await send(a.token, { ...hello, body_text: "x".repeat(300 * 1024) })).json.code).toBe("too_large");
    expect((await send(a.token, { ...hello, reply_to_id: "em_aaaaaaaaaaaaaaaa" })).status).toBe(404);
    expect(memoryOutbox).toEqual([]);
  });

  it("refuses control characters, loops to this server, and allows punycode TLDs", async () => {
    const a = await migratedAccount();
    for (const to of ["x\u0000y@example.com", "x\u0085y@example.com", "x\u2028y@example.com", "x\u007fy@example.com"]) {
      expect((await send(a.token, { ...hello, to })).json.field, JSON.stringify(to)).toBe("to");
    }
    for (const subject of ["a\u2028Bcc: x", "a\u2029b", "a\u0085b", "a\u0000b", "a\tb", "a\u009bb"]) {
      expect((await send(a.token, { ...hello, subject })).json.field, JSON.stringify(subject)).toBe("subject");
    }
    for (const to of ["me@shellmail.test", "x@mx.shellmail.test", "x@shellmail-try.test", "X@ShellMail.Test"]) {
      expect((await send(a.token, { ...hello, to })).json, to).toMatchObject({ field: "to", code: "invalid_field" });
    }
    expect(memoryOutbox).toEqual([]);
    expect((await send(a.token, { ...hello, to: "user@example.xn--p1ai" })).status).toBe(201);
    expect((await send(a.token, { ...hello, to: "user@xn--exmple-cua.com" })).status).toBe(201);
  });

  it("enforces the plan's daily quota, counting a send the provider failed (it may have gone out)", async () => {
    const a = await migratedAccount({ plan: "free" });
    memoryMailer.failNext = true;
    expect((await send(a.token, hello)).status).toBe(502);
    for (let i = 0; i < 9; i++) {
      if (i % 5 === 0) await clearBurst();
      expect((await send(a.token, hello)).status, `send ${i}`).toBe(201);
    }
    await clearBurst();
    const r = await send(a.token, hello);
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ code: "send_quota_exceeded", daily_limit: 10 });
    // A day later the quota is free again.
    await env.DB.prepare("UPDATE sent_messages SET created_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await send(a.token, hello)).status).toBe(201);
  });

  it("limits bursts to 5 a minute", async () => {
    const a = await migratedAccount({ plan: "reef" });
    for (let i = 0; i < 5; i++) expect((await send(a.token, hello)).status).toBe(201);
    expect((await send(a.token, hello)).json.code).toBe("rate_limited");
  });

  it("refuses a suspended token, and a token with no quota", async () => {
    const a = await migratedAccount();
    await env.DB.prepare("UPDATE tokens SET send_suspended_at = '2026-12-01T00:00:00.000Z'").run();
    expect((await send(a.token, hello)).json.code).toBe("send_suspended");
    await env.DB.prepare("UPDATE tokens SET send_suspended_at = NULL, send_quota_daily = NULL").run();
    expect((await send(a.token, hello)).json.code).toBe("send_quota_exceeded");
  });

  it("writes the recipient's domain, never the address or content, to the audit log", async () => {
    const a = await migratedAccount();
    await send(a.token, hello);
    const row = await env.DB.prepare("SELECT target, detail_json FROM audit_log WHERE action = 'POST /api/mail/send'").first<{ target: string; detail_json: string }>();
    expect(JSON.parse(row!.detail_json)).toEqual({ to_domain: "example.com", reply: false });
    expect(JSON.stringify(row)).not.toMatch(/user@|Hello|Hi there/);
  });
});

describe("review 7", () => {
  afterEach(() => vi.restoreAllMocks());
  // Every statement whose SQL starts with `prefix` fails when run, as D1 does.
  const failing = (prefix: string) => {
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (!sql.startsWith(prefix)) return prepare(sql);
      const down = { run: () => Promise.reject(new Error("d1 down")) };
      return { ...down, bind: () => down } as unknown as D1PreparedStatement;
    });
  };

  it("keeps sends counted after the inbox is purged, with their content gone", async () => {
    const a = await migratedAccount({ plan: "reef" });
    expect((await send(a.token, hello)).status).toBe(201);
    await purgeInbox(env, a.inboxId);
    const row = await env.DB.prepare("SELECT to_address, subject, body_text, body_html, reply_to_email, provider_id FROM sent_messages").first();
    expect(row).toEqual({ to_address: "", subject: "", body_text: null, body_html: null, reply_to_email: null, provider_id: "mem_1" });
    // Still counted toward the owner's cap: a second address of the same owner is refused.
    const b = await migratedAccount({ local: "other", plan: "reef" });
    expect((await v1("POST", "/api/mail/send", b.token, hello, { SEND_OWNER_DAILY_CAP: "1" })).json.code).toBe("send_capacity_reached");
  });

  it("reports a send the provider accepted as sent, even if recording it fails", async () => {
    const a = await migratedAccount();
    vi.spyOn(console, "error").mockImplementation(() => {});
    failing("UPDATE sent_messages SET status = 'sent'");
    const r = await send(a.token, hello);
    expect(r.status).toBe(201);
    expect(memoryOutbox).toHaveLength(1);
    vi.restoreAllMocks();
    expect(await env.DB.prepare("SELECT status FROM sent_messages").first<string>("status")).not.toBe("failed");
  });

  it("keeps the provider's error when recording the failure fails too", async () => {
    const a = await migratedAccount();
    vi.spyOn(console, "error").mockImplementation(() => {});
    memoryMailer.failNext = true;
    failing("UPDATE sent_messages SET status = 'failed'");
    expect((await send(a.token, hello)).status).toBe(502);
  });

  it("refuses a recipient domain that is not a valid host", async () => {
    const a = await migratedAccount();
    for (const to of ["user@.shellmail.test", "user@..com", "user@-a.com", "user@a-.com", `user@${"a".repeat(250)}.com`]) {
      expect((await send(a.token, { ...hello, to })).json, to).toMatchObject({ field: "to", code: "invalid_field" });
    }
    expect(memoryOutbox).toEqual([]);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sent_messages").first<number>("n")).toBe(0);
  });
});

describe("GET /api/mail/sent", () => {
  it("lists sent mail newest first with v1's shape", async () => {
    const a = await migratedAccount();
    await send(a.token, { ...hello, subject: "one" });
    await send(a.token, { ...hello, subject: "two" });
    const r = await v1("GET", "/api/mail/sent?limit=1", a.token);
    expect(r.json).toMatchObject({ address: a.address, sent_count: 2 });
    expect(r.json.emails).toHaveLength(1);
    expect(r.json.emails[0]).toMatchObject({ to_addr: "user@example.com", subject: "two", body_text: "Hi there!", status: "sent" });
  });
});

describe("metrics", () => {
  it("counts send outcomes and failed token auth by prefix only", async () => {
    const { captureMetrics } = await import("./metrics-helpers");
    const m = captureMetrics();
    const a = await migratedAccount();
    await send(a.token, hello);
    await v1("POST", "/api/mail/send", a.token, hello, { SEND_DISABLED: "on" });
    await v1("GET", "/api/mail", "sm_not_a_real_token_000000000000");
    expect(m.of("v1_send")).toEqual([["sent", "false"], ["disabled", "false"]]);
    expect(m.of("token_auth_failed")).toEqual([["sm"]]);
    expect(JSON.stringify(m.points)).not.toMatch(/user@|sm_not|Hello/);
    (await import("vitest")).vi.restoreAllMocks();
  });
});
