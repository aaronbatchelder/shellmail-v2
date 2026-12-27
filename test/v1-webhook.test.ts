// test/v1-webhook.test.ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hmacSha256, toHex } from "../src/lib/crypto";
import { kindOf, payloadFor, webhookUrlProblem } from "../src/webhooks";
import { call, signup } from "./helpers";
import { migratedAccount, mailTo, v1 } from "./v1-helpers";

afterEach(() => vi.restoreAllMocks());

describe("webhook URLs", () => {
  it("accepts public https URLs only", () => {
    expect(webhookUrlProblem("https://hooks.example.com/x", "shellmail.test")).toBeNull();
    for (const bad of [
      "http://example.com/x", "https://127.0.0.1/x", "https://localhost/x", "https://u:p@example.com/", "https://shellmail.test/api", "https://a.shellmail.test/",
      "https://x.workers.dev/hook", "https://x.pages.dev/hook", "https://host.internal/x", "https://a.local/x", "https://x.example.com:8443/x", "https://[::1]/x", "nope", 5,
    ]) {
      expect(webhookUrlProblem(bad, "shellmail.test"), String(bad)).not.toBeNull();
    }
  });

  it("refuses the demo domain (Stage A's TRY_DOMAIN) like the service's own", () => {
    expect(webhookUrlProblem("https://x.trymail.dev/hook", "shellmail.test", ["trymail.dev"])).not.toBeNull();
    expect(webhookUrlProblem("https://x.trymail.dev/hook", "shellmail.test", [undefined])).toBeNull();
  });

  it("formats Slack and Discord payloads as messages", () => {
    const m = { address: "a@shellmail.test", id: "em_x", from_addr: "n@github.com", from_name: "GitHub", subject: "Code", received_at: "t", otp_code: "123456", otp_link: null };
    expect(kindOf("https://hooks.slack.com/services/T/B/x")).toBe("slack");
    expect(kindOf("https://discord.com/api/webhooks/1/abc")).toBe("discord");
    expect(kindOf("https://example.com/hook")).toBe("json");
    expect(payloadFor("slack", m)).toEqual({ text: "New email to a@shellmail.test from GitHub: Code (code 123456)" });
    expect(payloadFor("json", m)).toEqual({ event: "email.received", address: m.address, email: { id: "em_x", from_addr: "n@github.com", from_name: "GitHub", subject: "Code", received_at: "t", otp_code: "123456", otp_link: null } });
  });
});

describe("/api/webhook", () => {
  it("sets, shows, replaces and deletes the token's webhook", async () => {
    const a = await migratedAccount();
    expect((await v1("GET", "/api/webhook", a.token)).json).toEqual({ configured: false, url: null, has_secret: false });
    const set = await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    expect(set.json).toMatchObject({ ok: true, url: "https://hooks.example.com/a" });
    expect(set.json.secret).toMatch(/^whsec_[a-z2-7]{32}$/);
    const again = await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/b" });
    expect(again.json.secret).not.toBe(set.json.secret);
    expect((await v1("GET", "/api/webhook", a.token)).json).toEqual({ configured: true, url: "https://hooks.example.com/b", has_secret: true });
    // A secret of the caller's choosing (openapi.json), within limits.
    expect((await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/c", secret: "my-own-secret-123456" })).json.secret).toBe("my-own-secret-123456");
    expect((await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/c", secret: "short" })).json.code).toBe("invalid_secret");
    expect((await v1("GET", "/api/webhook", a.token)).text).not.toContain("whsec_");
    expect((await v1("PUT", "/api/webhook", a.token, { url: "http://x.com" })).json.code).toBe("invalid_url");
    expect((await v1("DELETE", "/api/webhook", a.token)).json).toEqual({ ok: true, deleted: true });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first<{ n: number }>())!.n).toBe(0);
  });

  it("delivers a signed v1 payload when mail arrives, for a live Full token only", async () => {
    const a = await migratedAccount();
    const { secret } = (await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" })).json;
    const sent: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      sent.push({ url: String(url), init: init! });
      return new Response("ok");
    });
    await mailTo(a.address);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.init.body as string;
    expect(JSON.parse(body)).toMatchObject({ event: "email.received", address: a.address, email: { from_addr: "no-reply@github.com", otp_code: "482913" } });
    const headers = sent[0]!.init.headers as Record<string, string>;
    expect(headers["X-ShellMail-Signature"]).toBe(toHex(await hmacSha256(new TextEncoder().encode(secret), body)));

    // The owner lowers the token to Sandbox: no more content leaves through the webhook.
    await env.DB.prepare("UPDATE tokens SET profile = 'sandbox'").run();
    await mailTo(a.address);
    expect(sent).toHaveLength(1);
  });

  it("never follows a redirect", async () => {
    const a = await migratedAccount();
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    const inits: RequestInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      inits.push(init!);
      return new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/" } });
    });
    await mailTo(a.address);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.redirect).toBe("manual");
  });

  it("never fails delivery when the webhook does", async () => {
    const a = await migratedAccount();
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect((await mailTo(a.address)).rejected).toBeNull();
    expect((await v1("GET", "/api/mail", a.token)).json.emails).toHaveLength(1);
  });

  it("is deleted, URL and secret, when the owner revokes the token", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    const { owner_key } = await signup("owner@example.com");
    expect((await call("DELETE", `/v2/tokens/${a.tokenId}`, { token: owner_key })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first<{ n: number }>())!.n).toBe(0);
  });
});
