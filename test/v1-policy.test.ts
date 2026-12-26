// test/v1-policy.test.ts
// Every v1 path driven with Full credentials. test/policy-matrix.test.ts drives them with Sandbox ones.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ROUTES } from "../src/policy";
import { call, signup } from "./helpers";
import { start } from "./start-helpers";
import { migratedAccount, mailTo, onlyEmailId } from "./v1-helpers";

const V1_ROUTES = Object.keys(ROUTES).filter((k) => ROUTES[k]!.auth === "agent" && (ROUTES[k] as { minProfile: string }).minProfile === "full");
const BODY = "BODY_MARKER_7Hq2";

const BODIES: Record<string, unknown> = {
  "POST /api/mail/send": { to: "user@example.com", subject: "s", body_text: "b" },
  "PATCH /api/mail/:id": { is_read: true },
  "PUT /api/webhook": { url: "https://hooks.example.com/x" },
  "POST /api/auth/verify-recovery/request": { recovery_email: "nobody@example.com" },
  "POST /api/auth/verify-recovery/confirm": { code: "000000" },
};

async function world() {
  const mine = await migratedAccount({ email: "a@example.com", local: "mine" });
  // Same owner, another address: a sibling must not reach this one's mail.
  const sibling = await migratedAccount({ email: "a@example.com", local: "sibling" });
  const stranger = await migratedAccount({ email: "b@example.com", local: "stranger" });
  await mailTo(mine.address, { text: `Your code is 482913 ${BODY}` });
  const emailId = await onlyEmailId();
  const thread = (await env.DB.prepare("SELECT thread_id FROM messages").first<{ thread_id: string }>())!.thread_id;
  const path = (route: string) => route.split(" ")[1]!.replace("/threads/:id", `/threads/${thread}`).replace(":id", emailId);
  return { mine, sibling, stranger, emailId, path };
}

describe("v1 paths with Full tokens", () => {
  it.each(V1_ROUTES)("%s: the owner's Full token works; a sibling or stranger reaches nothing of it", async (route) => {
    const { mine, sibling, stranger, emailId, path } = await world();
    const [method] = route.split(" ") as [string];
    for (const other of [sibling, stranger]) {
      const r = await call(method, path(route), { token: other.token, body: BODIES[route] });
      expect(r.text, route).not.toContain(BODY);
      expect(r.text, route).not.toContain(emailId);
      expect(r.text, route).not.toContain(mine.address);
    }
    // Still there after the others tried.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?").bind(emailId).first<{ n: number }>())!.n).toBe(1);
    const own = await call(method, path(route), { token: mine.token, body: BODIES[route] });
    expect(own.status, route).toBeLessThan(500);
    expect([401, 403], route).not.toContain(own.status);
  });

  it("the owner key and Sandbox tokens of the same owner get no mail through v1 paths", async () => {
    const { path } = await world();
    // A migrated owner's signup is a recovery: it returns the owner key only.
    const { owner_key } = await signup("a@example.com");
    const agent_token = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json.token;
    for (const route of V1_ROUTES) {
      const [method] = route.split(" ") as [string];
      for (const token of [owner_key, agent_token]) {
        const r = await call(method, path(route), { token, body: BODIES[route] });
        expect(r.status, route).toBe(403);
        expect(r.text).not.toContain(BODY);
      }
    }
  });

  it("unclaimed and probation tokens (Stage A) get nothing through v1 paths, even if raised to Full", async () => {
    const { mine, path } = await world();
    const unclaimed = (await start()).json.demo.agent_token as string;
    const { owner_key } = await signup("a@example.com");
    const probation = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json;
    await env.DB.prepare("UPDATE tokens SET probation_until = ? WHERE id = ?").bind(new Date(Date.now() + 86_400_000).toISOString(), probation.id).run();
    for (const route of V1_ROUTES) {
      const [method] = route.split(" ") as [string];
      for (const token of [unclaimed, probation.token]) {
        const r = await call(method, path(route), { token, body: BODIES[route] });
        expect([r.status, r.json?.code], route).toEqual([403, "not_in_profile"]);
      }
    }
    // Defence in depth: an unclaimed token is refused by tier even at the Full profile.
    await env.DB.prepare("UPDATE tokens SET profile = 'full' WHERE owner_id IN (SELECT id FROM owners WHERE tier = 'unclaimed')").run();
    for (const route of V1_ROUTES) {
      const [method] = route.split(" ") as [string];
      const r = await call(method, path(route), { token: unclaimed, body: BODIES[route] });
      expect([r.status, r.json?.code], route).toEqual([403, "claim_required"]);
      expect(r.text).not.toContain(BODY);
      expect(r.text).not.toContain(mine.address);
    }
  });

  it("a revoked migrated token is refused everywhere", async () => {
    const { mine, path } = await world();
    await env.DB.prepare("UPDATE tokens SET revoked_at = '2026-12-01T00:00:00.000Z' WHERE id = ?").bind(mine.tokenId).run();
    for (const route of V1_ROUTES) {
      const [method] = route.split(" ") as [string];
      expect((await call(method, path(route), { token: mine.token, body: BODIES[route] })).status, route).toBe(401);
    }
  });

  it("GET /v2/me offers a Full token every v1 tool", async () => {
    const { mine } = await world();
    const tools = (await call("GET", "/v2/me", { token: mine.token })).json.tools;
    expect(tools.filter((t: string) => t.startsWith("shellmail_")).sort()).toEqual([
      "shellmail_delete", "shellmail_inbox", "shellmail_mark_read", "shellmail_otp", "shellmail_read",
      "shellmail_search", "shellmail_send", "shellmail_sent", "shellmail_thread", "shellmail_threads",
    ]);
  });

  it("serves GET /api/mail/otp from its own handler, not as an email id", async () => {
    const { mine } = await world();
    await call("GET", "/api/mail/otp", { token: mine.token });
    const row = await env.DB.prepare("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1").first<{ action: string }>();
    expect(row!.action).toBe("GET /api/mail/otp");
  });
});
