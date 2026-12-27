// test/provider-events.test.ts
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { hmacSha256 } from "../src/lib/crypto";
import { verifySvix } from "../src/api/provider-events";
import { captureMetrics } from "./metrics-helpers";
import { migratedAccount, v1 } from "./v1-helpers";

afterEach(() => vi.restoreAllMocks());

const SECRET = `whsec_${btoa("test-signing-key-0123456789")}`;
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function signed(body: string, ts = Math.floor(Date.now() / 1000)) {
  const key = Uint8Array.from(atob(SECRET.slice(6)), (c) => c.charCodeAt(0));
  const sig = b64(await hmacSha256(key, `msg_1.${ts}.${body}`));
  return { "svix-id": "msg_1", "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` };
}

async function post(body: string, headers: Record<string, string>, secret = SECRET) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request("https://shellmail.test/internal/resend/events", { method: "POST", headers, body }), { ...env, RESEND_WEBHOOK_SECRET: secret }, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, json: (await res.json()) as any };
}

describe("verifySvix", () => {
  it("accepts a good signature and refuses a bad, stale or missing one", async () => {
    const h = await signed("{}");
    const args = { id: h["svix-id"], timestamp: h["svix-timestamp"], signature: h["svix-signature"] };
    expect(await verifySvix(SECRET, args, "{}")).toBe(true);
    expect(await verifySvix(SECRET, args, "{ }")).toBe(false);
    expect(await verifySvix(SECRET, { ...args, signature: "v1,AAAA" }, "{}")).toBe(false);
    expect(await verifySvix(SECRET, args, "{}", Number(args.timestamp) + 600)).toBe(false);
    expect(await verifySvix(SECRET, { ...args, id: undefined }, "{}")).toBe(false);
  });
});

describe("POST /internal/resend/events", () => {
  it("is not there without a signing secret", async () => {
    expect((await post("{}", await signed("{}"), "")).status).toBe(404);
  });

  it("refuses unsigned events", async () => {
    expect((await post("{}", {})).status).toBe(401);
  });

  it("marks bounces and suspends a token after three", async () => {
    const a = await migratedAccount({ plan: "reef" });
    for (let i = 0; i < 3; i++) await v1("POST", "/api/mail/send", a.token, { to: `u${i}@example.com`, subject: "s", body_text: "b" });
    const ids = (await env.DB.prepare("SELECT provider_id FROM sent_messages ORDER BY rowid").all<{ provider_id: string }>()).results.map((r) => r.provider_id);
    for (const [i, id] of ids.entries()) {
      const body = JSON.stringify({ type: i === 2 ? "email.complained" : "email.bounced", data: { email_id: id } });
      expect((await post(body, await signed(body))).json).toEqual({ ok: true });
      const t = await env.DB.prepare("SELECT send_suspended_at FROM tokens WHERE id = ?").bind(a.tokenId).first<{ send_suspended_at: string | null }>();
      expect(t!.send_suspended_at === null, `after ${i + 1}`).toBe(i < 2);
    }
    expect((await v1("POST", "/api/mail/send", a.token, { to: "x@example.com", subject: "s", body_text: "b" })).json.code).toBe("send_suspended");
    expect((await env.DB.prepare("SELECT action FROM audit_log WHERE action = 'send.suspended'").all()).results).toHaveLength(1);
  });

  it("counts only hard bounces toward suspension, and caps the body", async () => {
    const a = await migratedAccount({ plan: "reef" });
    for (let i = 0; i < 3; i++) await v1("POST", "/api/mail/send", a.token, { to: `u${i}@example.com`, subject: "s", body_text: "b" });
    const ids = (await env.DB.prepare("SELECT provider_id FROM sent_messages ORDER BY rowid").all<{ provider_id: string }>()).results.map((r) => r.provider_id);
    const m = captureMetrics();
    for (const id of ids) {
      const body = JSON.stringify({ type: "email.bounced", data: { email_id: id, bounce: { type: "Transient" } } });
      await post(body, await signed(body));
    }
    const statuses = (await env.DB.prepare("SELECT status FROM sent_messages").all<{ status: string }>()).results.map((r) => r.status);
    expect(statuses).toEqual(["bounced_soft", "bounced_soft", "bounced_soft"]);
    expect((await env.DB.prepare("SELECT send_suspended_at FROM tokens WHERE id = ?").bind(a.tokenId).first())!.send_suspended_at).toBeNull();
    expect(m.of("provider_event")).toEqual(Array(3).fill(["bounced_soft", "false"]));
    const big = JSON.stringify({ type: "email.bounced", data: { email_id: "x", pad: "x".repeat(70 * 1024) } });
    expect((await post(big, await signed(big))).status).toBe(413);
  });

  it("only ever moves a message's status up: a complaint or hard bounce is never undone by a later soft bounce", async () => {
    const a = await migratedAccount({ plan: "reef" });
    await v1("POST", "/api/mail/send", a.token, { to: "u@example.com", subject: "s", body_text: "b" });
    const id = (await env.DB.prepare("SELECT provider_id FROM sent_messages").first<{ provider_id: string }>())!.provider_id;
    const event = async (type: string, bounce?: string) => {
      const body = JSON.stringify({ type, data: { email_id: id, ...(bounce && { bounce: { type: bounce } }) } });
      await post(body, await signed(body));
      return (await env.DB.prepare("SELECT status FROM sent_messages").first<{ status: string }>())!.status;
    };
    expect(await event("email.bounced", "Transient")).toBe("bounced_soft");
    expect(await event("email.complained")).toBe("complained");
    expect(await event("email.bounced", "Permanent")).toBe("complained");
    expect(await event("email.bounced", "Transient")).toBe("complained");
  });

  it("ignores events it has no use for", async () => {
    const body = JSON.stringify({ type: "email.delivered", data: { email_id: "x" } });
    expect((await post(body, await signed(body))).json).toEqual({ ok: true, ignored: true });
  });
});
