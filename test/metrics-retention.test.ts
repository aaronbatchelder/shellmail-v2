import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { MAX_COUNT, VALUES, metricsSink, toDataPoint } from "../src/metrics";
import { retentionValues, runRetention } from "../src/retention";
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

it("records a run as having failures when a step fails, not only when an inbox purge does", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const failing = { ...env, DB: { prepare: () => { throw new Error("D1 down"); } } } as unknown as typeof env;
  const m = captureMetrics();
  const s = await runRetention(failing);
  expect(s.inboxes_failed).toBe(0);
  expect(m.of("retention_run")).toEqual([["true"]]);
});

it("writes a retention point the vocabulary accepts, never a rejected one", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const write = vi.spyOn(metricsSink, "write").mockImplementation(() => {});
  await runRetention(env);
  expect(warn.mock.calls.map((c) => c[0])).not.toContain("metrics_rejected");
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]![1].indexes).toEqual(["retention_run"]);
});

it("keeps recording if RetentionSummary gains a field: values are picked by name", () => {
  const summary = { inboxes_purged: 1, inboxes_failed: 0, codes_deleted: 2, rate_events_deleted: 3, audit_deleted: 4, unclaimed_purged: 5, sessions_deleted: 6, messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0, some_new_count: 9 };
  const values = retentionValues(summary);
  expect(Object.keys(values)).toEqual(Object.keys(VALUES.retention_run));
  expect(toDataPoint("retention_run", { had_failures: false }, values)).toEqual({
    indexes: ["retention_run"],
    blobs: ["retention_run", "false"],
    doubles: [1, 1, 0, 2, 3, 4],
  });
});

it("clamps a count above the vocabulary's limit instead of dropping the run", () => {
  const values = retentionValues({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 2_500_000, audit_deleted: 7, unclaimed_purged: 0, sessions_deleted: 0, messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0 });
  expect(values.rate_events_deleted).toBe(MAX_COUNT);
  expect(toDataPoint("retention_run", { had_failures: false }, values)?.doubles).toEqual([1, 0, 0, 0, MAX_COUNT, 7]);
});
