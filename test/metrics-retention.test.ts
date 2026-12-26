import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { runRetention } from "../src/retention";
import { call, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

it("records each retention run with its counts", async () => {
  const { agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token })).json;
  await env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(inbox.inbox_id).run();
  vi.spyOn(console, "log").mockImplementation(() => {});
  const m = captureMetrics();
  const s = await runRetention(env);
  expect(s.inboxes_purged).toBe(1);
  expect(m.points).toEqual([
    { event: "retention_run", dims: ["false"], doubles: [1, s.inboxes_purged, s.inboxes_failed, s.codes_deleted, s.rate_events_deleted, s.audit_deleted] },
  ]);
});
