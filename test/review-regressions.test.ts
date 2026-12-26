// test/review-regressions.test.ts — the adversarial review's proofs of concept, ported. Each must now fail
// to exploit.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";
import { approve, goPath, linkPath, page, poll, start } from "./start-helpers";

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => vi.restoreAllMocks());

describe("I-1: approval can't be redirected to another account unseen", () => {
  it("P1: a second email for the same code is refused, and the agent learns who approved", async () => {
    const s = (await start({ client: "mcp/2.0.1" }, { ip: "203.0.113.5" })).json;
    const go = goPath(s.verify_url);
    expect((await page("POST", go, { email: "victim@example.com" }, { ip: "203.0.113.5" })).status).toBe(200);
    const victimLink = linkPath("victim@example.com");
    const attacker = await page("POST", go, { email: "attacker@evil.com" }, { ip: "198.51.100.9" });
    expect(attacker.status).toBe(409);
    expect(attacker.text).toContain("already sent");
    expect(memoryOutbox.map((m) => m.to)).toEqual(["victim@example.com"]);
    expect((await page("GET", victimLink)).status).toBe(200);
    // The same email may ask again (a lost mail).
    expect((await page("POST", go, { email: "victim@example.com" }, { ip: "203.0.113.5" })).status).toBe(200);
    expect((await approve(linkPath("victim@example.com"))).status).toBe(200);
    const p = await poll(s.session_secret);
    expect(p.json).toMatchObject({ status: "approved", approved_by: "v•••@example.com" });
    expect(p.json.message).toContain("v•••@example.com");
  });

  it("throttles unknown codes and links globally, reporting it once", async () => {
    const { report } = await import("../src/sentry");
    const message = vi.spyOn(report, "message").mockImplementation(() => {});
    const m = captureMetrics();
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO rate_events (key, ts) SELECT 'go-miss-global', ? FROM n")
      .bind(new Date().toISOString()).run();
    const r = await page("GET", "/go/BBBB-BBBB", {}, { ip: "203.0.113.50" });
    expect(r.status).toBe(503);
    expect((await page("GET", `/go/link/${"a".repeat(32)}`, {}, { ip: "198.51.100.50" })).status).toBe(503);
    expect(message.mock.calls).toEqual([["go_miss_flood"]]);
    expect(m.of("go_abuse")).toEqual([["miss_flood"], ["miss_flood"]]);
  });
});
