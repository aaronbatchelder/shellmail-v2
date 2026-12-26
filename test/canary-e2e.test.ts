// The canary end to end against the real Worker: its real request sequence, and its real email (as built by
// canary/src/canary.ts and sent to Resend) delivered through the real inbound handler, DKIM-passed for the
// canary's sending domain. Checks that wait_for_code extracts the canary's code, so a change to extraction or
// verification that would break the production canary fails here first.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { runCanary, type CanaryEnv } from "../canary/src/canary";
import worker from "../src/index";
import { deliverRaw, pass, rawEmail, signup } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const FROM_ADDRESS = "ShellMail Canary <canary@canary.shellmail.ai>";

function wiring() {
  const delivered: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host === "api.resend.com") {
      const mail = JSON.parse(String(init.body)) as { from: string; to: string[]; subject: string; text: string };
      const [, fromName, from] = /^(.*) <([^>]+)>$/.exec(mail.from)!;
      const source = rawEmail({ from: from!, fromName, to: mail.to[0]!, subject: mail.subject, text: mail.text, auth: pass("canary.shellmail.ai") });
      await deliverRaw(mail.to[0]!, source, { from: from! });
      delivered.push(mail.text);
      return Response.json({ id: "re_1" });
    }
    if (url.host === "heartbeat.test") return new Response("ok");
    // The ShellMail API: the real Worker.
    const ctx = createExecutionContext();
    const { signal: _signal, ...rest } = init;
    const res = await worker.fetch(new Request(`https://shellmail.test${url.pathname}${url.search}`, rest), env, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }) as typeof fetch;
  return { delivered, fetchImpl };
}

it("fresh mode: the canary's own email yields its code through the real inbound handler and wait_for_code", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { agent_token } = await signup("canary-e2e@example.com");
  const canaryEnv: CanaryEnv = {
    CANARY_MODE: "fresh",
    API_BASE: "https://api.test",
    FROM_ADDRESS,
    FROM_DOMAIN: "shellmail.ai",
    CANARY_AGENT_TOKEN: agent_token,
    RESEND_API_KEY: "re_test",
    HEARTBEAT_URL: "https://heartbeat.test/hb",
  };
  const { delivered, fetchImpl } = wiring();
  let t = 0;
  const result = await runCanary(canaryEnv, { fetch: fetchImpl, now: () => (t += 10), code: () => "604213", sleep: async () => {}, timeout: (ms) => AbortSignal.timeout(ms) });
  expect(result).toMatchObject({ ok: true, stage: null, attempts: 1, delete_failed: false });
  expect(delivered).toHaveLength(1);
  const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes WHERE deleted_at IS NULL").first<{ n: number }>();
  expect(live!.n).toBe(0);
});

it("fixed mode: reads past earlier codes and gets this run's code", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { agent_token } = await signup("canary-fixed@example.com");
  const ctx = createExecutionContext();
  const created = await worker.fetch(
    new Request("https://shellmail.test/v2/inboxes", { method: "POST", headers: { Authorization: `Bearer ${agent_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ for: "shellmail.ai" }) }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const inbox = (await created.json()) as { inbox_id: string };
  const { fetchImpl } = wiring();
  const canaryEnv: CanaryEnv = {
    CANARY_MODE: "fixed",
    API_BASE: "https://api.test",
    FROM_ADDRESS,
    FROM_DOMAIN: "shellmail.ai",
    FIXED_INBOX_ID: inbox.inbox_id,
    CANARY_AGENT_TOKEN: agent_token,
    RESEND_API_KEY: "re_test",
    HEARTBEAT_URL: "https://heartbeat.test/hb",
  };
  const deps = (code: string) => ({ fetch: fetchImpl, now: () => Date.now(), code: () => code, sleep: async () => {}, timeout: (ms: number) => AbortSignal.timeout(ms) });
  expect(await runCanary(canaryEnv, deps("111222"))).toMatchObject({ ok: true, mode: "fixed" });
  expect(await runCanary(canaryEnv, deps("333444"))).toMatchObject({ ok: true, mode: "fixed" });
});
