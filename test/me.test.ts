// test/me.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TOOLS, ROUTES, atLeast } from "../src/policy";
import { call, deliver, pass, signup } from "./helpers";
import { migratedAccount } from "./v1-helpers";

describe("sm_ tokens", () => {
  it("authenticate as the Full token the migration stored, and stop when revoked", async () => {
    const a = await migratedAccount();
    expect((await call("GET", "/v2/me", { token: a.token })).json).toMatchObject({ token_id: a.tokenId, profile: "full" });
    await env.DB.prepare("UPDATE tokens SET revoked_at = '2026-12-01T00:00:00.000Z'").run();
    expect((await call("GET", "/v2/me", { token: a.token })).status).toBe(401);
  });

  it("are refused with another prefix or an unknown hash scheme", async () => {
    const a = await migratedAccount();
    expect((await call("GET", "/v2/me", { token: a.token.replace(/^sm_/, "sma_") })).status).toBe(401);
    await env.DB.prepare("UPDATE tokens SET hash_scheme = 'v1_unknown'").run();
    expect((await call("GET", "/v2/me", { token: a.token })).status).toBe(401);
  });
});

describe("GET /v2/me", () => {
  it("lists only the tools the token may use", async () => {
    const { agent_token } = await signup();
    const sandbox = (await call("GET", "/v2/me", { token: agent_token })).json;
    expect(sandbox).toMatchObject({ profile: "sandbox", v1_address: null, send_quota_daily: null });
    expect(sandbox.tools.sort()).toEqual(["create_inbox", "delete_inbox", "list_emails", "wait_for_code", "wait_for_email"]);
    const a = await migratedAccount({ email: "v1@example.com" });
    const full = (await call("GET", "/v2/me", { token: a.token })).json;
    expect(full).toMatchObject({ profile: "full", v1_address: a.address, send_quota_daily: 10 });
    expect(full.tools).toContain("wait_for_code");
  });

  it("names only routes that exist, at a profile that allows them", () => {
    for (const [name, tool] of Object.entries(TOOLS)) {
      for (const route of tool.routes) {
        const rule = ROUTES[route];
        expect(rule, `${name}: ${route}`).toMatchObject({ auth: "agent" });
        expect(atLeast(tool.profile, (rule as { minProfile: "sandbox" | "full" }).minProfile), name).toBe(true);
      }
    }
  });
});

describe("Full tokens on v2 Sandbox endpoints", () => {
  it("get the Sandbox view, sender checks included, of inboxes they create", async () => {
    const a = await migratedAccount();
    const inbox = (await call("POST", "/v2/inboxes", { token: a.token, body: { for: "github.com" } })).json;
    await deliver({ from: "x@githab.com", to: inbox.address, subject: "Code", text: "Your code is 987654", auth: pass("githab.com") });
    const r = await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: a.token });
    expect(r.json.error).toBe("ignored_other_domain");
    expect(r.text).not.toContain("987654");
  });
});
