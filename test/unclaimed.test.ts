// test/unclaimed.test.ts — the unclaimed tier (proposal 5.4-5.6; section 7 tests 11, 15, 17, 18).
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, register } from "../src/api/app";
import { ROUTES } from "../src/policy";
import { call } from "./helpers";
import { start } from "./start-helpers";

afterEach(() => vi.restoreAllMocks());

describe("claim_required", () => {
  it("refuses POST /v2/inboxes to an unclaimed token, naming the session's verify_url", async () => {
    const s = (await start()).json;
    const r = await call("POST", "/v2/inboxes", { token: s.demo.agent_token, body: { for: "acme.com" } });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ error: "claim_required", verify_url: s.verify_url });
    expect(r.json.next_step).toBe(`Ask your human to open ${s.verify_url} and approve this agent.`);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes").first<number>("n")).toBe(1); // only the demo
    // The refusal is audited on the unclaimed owner, like any refusal of a known agent.
    const row = await env.DB.prepare("SELECT action, result FROM audit_log").first();
    expect(row).toEqual({ action: "POST /v2/inboxes", result: "claim_required" });
  });

  it("keeps a newly declared agent route closed to unclaimed tokens unless it says otherwise", async () => {
    const s = (await start()).json;
    const key = "GET /v2/stage-a-meta-test";
    (ROUTES as Record<string, unknown>)[key] = { auth: "agent", minProfile: "sandbox" };
    try {
      const t = createApp();
      register(t, key, (c) => c.json({ ok: true }));
      const res = await t.request("/v2/stage-a-meta-test", { headers: { Authorization: `Bearer ${s.demo.agent_token}` } }, env);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: "claim_required" });
    } finally {
      delete (ROUTES as Record<string, unknown>)[key];
    }
  });
});
