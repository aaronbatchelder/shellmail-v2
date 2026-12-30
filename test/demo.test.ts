// test/demo.test.ts — the demo inbox (proposal 5.4; section 7 tests 2 and 16).
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, deliver, deliverRaw, pass, rawEmail, signup } from "./helpers";
import { captureMetrics, callWith } from "./metrics-helpers";
import { approve, start, startAndLink } from "./start-helpers";

const DEMO = `demo@${env.DOMAIN}`;
const REJECTED = "Address not accepted";
const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...args).first<{ n: number }>())!.n;
const demoMail = (to: string, code = "482913") => ({ from: DEMO, to, subject: "Your ShellMail demo code", text: `Your ShellMail demo verification code is ${code}.`, auth: pass(env.DOMAIN) });
const objects = async (inboxId: string) => (await env.MAIL.list({ prefix: `${inboxId}/` })).objects.length;

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => vi.restoreAllMocks());

async function demo() {
  const s = (await start()).json;
  return { secret: s.session_secret as string, token: s.demo.agent_token as string, inbox: s.demo.inbox_id as string, address: s.demo.address as string };
}

describe("POST /v2/demo/send", () => {
  it("writes a code from the demo sender straight into the demo inbox, once per session, sending no mail", async () => {
    const d = await demo();
    const r = await call("POST", "/v2/demo/send", { token: d.token });
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ status: "sent", inbox_id: d.inbox });
    expect(memoryOutbox).toHaveLength(0);
    expect(await count("rate_events WHERE key = 'owner-mail'")).toBe(0);
    const code = await call("GET", `/v2/inboxes/${d.inbox}/code?wait=0`, { token: d.token });
    expect(code.status).toBe(200);
    expect(code.json).toMatchObject({ from: DEMO, sender_verified: true, code: expect.stringMatching(/^\d{6}$/) });
    expect(code.json.sender_check).toContain(`passed: verified sender on ${env.DOMAIN}`);
    const row = await env.DB.prepare("SELECT auth_json, r2_key, body_retained FROM messages").first<any>();
    expect(JSON.parse(row.auth_json)).toEqual({ source: "verified-demo" });
    expect([row.r2_key, row.body_retained]).toEqual([null, 0]);
    expect(await objects(d.inbox)).toBe(0);
    const again = await call("POST", "/v2/demo/send", { token: d.token });
    expect([again.status, again.json.error]).toEqual([429, "demo_already_sent"]);
    expect(await count("messages")).toBe(1);
  });

  it("does not write past the demo inbox's 3 messages", async () => {
    const d = await demo();
    for (let i = 0; i < 3; i++) await deliver(demoMail(d.address, `22222${i}`));
    const r = await call("POST", "/v2/demo/send", { token: d.token });
    expect([r.status, r.json.error]).toEqual([409, "demo_inbox_full"]);
    expect(await count("messages")).toBe(3);
  });

  it("is a 404 for a token without a demo inbox", async () => {
    const { agent_token } = await signup();
    memoryOutbox.length = 0;
    expect((await call("POST", "/v2/demo/send", { token: agent_token })).status).toBe(404);
    const noDemo = (await start({}, { env: { TRY_DOMAIN: undefined }, ip: "203.0.113.7" })).json;
    expect(noDemo.demo).toBeNull();
    // Its token is unclaimed and has no demo inbox.
    const token = (await call("POST", "/v2/start/poll", { body: { session_secret: noDemo.session_secret } })).json;
    expect(token.status).toBe("pending");
    expect(memoryOutbox).toHaveLength(0);
  });

  it("counts demo_code_sent", async () => {
    const m = captureMetrics();
    const d = await demo();
    await call("POST", "/v2/demo/send", { token: d.token });
    expect(m.of("start_funnel")).toContainEqual(["demo_code_sent", "none"]);
    expect(m.of("owner_code_email")).toEqual([]);
    expect(m.of("email_received")).toEqual([["stored", "true", "false", "false", "false"]]);
  });
});

describe("mail to a demo inbox", () => {
  it("accepts verified mail from the demo sender, and wait_for_code returns its code", async () => {
    const d = await demo();
    expect((await deliver(demoMail(d.address))).rejected).toBeNull();
    const r = await call("GET", `/v2/inboxes/${d.inbox}/code?wait=0`, { token: d.token });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ code: "482913", sender_verified: true });
    expect(r.json.sender_check).toContain(`passed: verified sender on ${env.DOMAIN}`);
    expect(await objects(d.inbox)).toBe(0);
  });

  it.each([
    ["the demo sender, forged (no passing signature)", (to: string) => ({ ...demoMail(to), auth: `mx.test; dkim=fail header.d=${env.DOMAIN}; spf=fail; dmarc=fail` })],
    ["any other verified sender", (to: string) => ({ from: "no-reply@acme.com", to, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") })],
    ["ShellMail's own code sender (noreply@DOMAIN), verified", (to: string) => ({ ...demoMail(to), from: `noreply@${env.DOMAIN}` })],
    ["a look-alike of the demo address", (to: string) => ({ ...demoMail(to), from: `demo+x@${env.DOMAIN}` })],
  ])("rejects %s permanently and stores nothing", async (_name, mail) => {
    const d = await demo();
    const r = await deliver(mail(d.address));
    expect(r.rejected).toBe(REJECTED);
    expect(await count("messages")).toBe(0);
    expect(await objects(d.inbox)).toBe(0);
  });

  it("rejects a message over 64 KB without reading it", async () => {
    const d = await demo();
    const r = await deliverRaw(d.address, rawEmail(demoMail(d.address)), { rawSize: 64 * 1024 + 1 });
    expect(r).toEqual({ rejected: REJECTED, read: false });
  });

  it("accepts 3 messages in all, then rejects", async () => {
    const d = await demo();
    for (let i = 0; i < 3; i++) expect((await deliver(demoMail(d.address, `11111${i}`))).rejected).toBeNull();
    expect((await deliver(demoMail(d.address))).rejected).toBe(REJECTED);
    expect(await count("messages")).toBe(3);
    expect(await objects(d.inbox)).toBe(0);
  });

  it("keeps the demo rules once the inbox belongs to an owner who stores bodies", async () => {
    const { owner_key } = await signup("h@example.com");
    expect((await call("PUT", "/v2/settings", { token: owner_key, body: { discard_bodies: false } })).status).toBe(200);
    const { session, link } = await startAndLink("h@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    expect((await deliver({ from: "no-reply@acme.com", to: session.demo.address, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") })).rejected).toBe(REJECTED);
    expect((await deliver(demoMail(session.demo.address))).rejected).toBeNull();
    expect(await objects(session.demo.inbox_id)).toBe(0);
  });

  it("counts a rejected sender in email_received", async () => {
    const m = captureMetrics();
    const d = await demo();
    await deliver({ from: "no-reply@acme.com", to: d.address, subject: "x", text: "x", auth: pass("acme.com") });
    expect(m.of("email_received")).toEqual([["rejected_sender", "false", "false", "false", "false"]]);
  });
});

describe("the recursive signup stays closed", () => {
  it("a demo inbox can neither be an owner email nor receive ShellMail's code mail", async () => {
    const d = await demo();
    expect((await call("POST", "/v2/owners", { body: { email: d.address } })).json.error).toBe("invalid_email");
    expect((await deliver({ ...demoMail(d.address), from: `noreply@${env.DOMAIN}`, text: "Your ShellMail setup code is 123456." })).rejected).toBe(REJECTED);
  });
});

describe("metrics for the demo", () => {
  it("counts demo_code_returned for an unclaimed token, not first_code", async () => {
    const m = captureMetrics();
    const d = await demo();
    await deliver(demoMail(d.address));
    const r = await callWith("GET", `/v2/inboxes/${d.inbox}/code?wait=0`, { token: d.token });
    expect(r.status).toBe(200);
    expect(m.of("start_funnel")).toContainEqual(["demo_code_returned", "none"]);
    expect(m.of("first_code")).toEqual([]);
    expect(await env.DB.prepare("SELECT first_code_at FROM owners WHERE id <> 'own_detached'").first<string | null>("first_code_at")).toBeNull();
  });
});

describe("demo rules fail safe", () => {
  it("keep applying to an approved demo inbox after TRY_DOMAIN is unset", async () => {
    const { session, link } = await startAndLink("h@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    const other = { from: "no-reply@acme.com", to: session.demo.address, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") };
    const { createExecutionContext, waitOnExecutionContext } = await import("cloudflare:test");
    const worker = (await import("../src/index")).default;
    let rejected: string | null = null;
    const bytes = new TextEncoder().encode(rawEmail(other));
    const message = {
      from: other.from, to: other.to, headers: new Headers(), raw: new Response(bytes).body!, rawSize: bytes.byteLength,
      setReject(r: string) { rejected = r; }, async forward() {}, async reply() {},
    } as unknown as ForwardableEmailMessage;
    const ctx = createExecutionContext();
    await worker.email(message, { ...env, TRY_DOMAIN: undefined }, ctx);
    await waitOnExecutionContext(ctx);
    expect(rejected).toBe(REJECTED);
  });

  it("refuse to write demo mail as the owner-code sender", async () => {
    const d = await demo();
    const same = { DEMO_FROM: `noreply@${env.DOMAIN}` };
    const r = await call("POST", "/v2/demo/send", { token: d.token, env: same });
    expect([r.status, r.json.error]).toEqual([503, "demo_unavailable"]);
    expect(memoryOutbox).toHaveLength(0);
  });
});
