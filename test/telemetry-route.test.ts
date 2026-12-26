import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { GLOBAL_PER_DAY, PER_SENDER_PER_DAY, parseReport, senderKey } from "../src/api/telemetry";
import { callWith, captureMetrics } from "./metrics-helpers";

// The hosted receiver: the route is on, and the IP salt is set.
const on = { ...env, TELEMETRY_RECEIVER: "on", TELEMETRY_IP_SALT: "test-salt" } as Env;
const rateKeys = async () => (await env.DB.prepare("SELECT key FROM rate_events").all<{ key: string }>()).results.map((r) => r.key);

afterEach(() => vi.restoreAllMocks());

const REPORT = { schema: 1, version: "2.0.0", inbox_count_bucket: 10, profile_counts_bucketed: { sandbox: 10, reader: 0, full: 1 } };
const IP = "203.0.113.7";
const fromIp = (body: unknown, ip = IP, e: Env = on) => callWith("POST", "/v2/telemetry", { body, headers: { "CF-Connecting-IP": ip }, env: e });
const fill = (key: string, n: number) =>
  env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2) INSERT INTO rate_events (key, ts) SELECT ?1, ?3 FROM n")
    .bind(key, n, new Date().toISOString())
    .run();

it("accepts a well-formed report and records only its buckets", async () => {
  const m = captureMetrics();
  const r = await fromIp(REPORT);
  expect([r.status, r.json]).toEqual([202, { ok: true }]);
  expect(m.of("telemetry_report")).toEqual([["2.0.0", "10", "10", "0", "1"]]);
});

it("records an unknown version as other", async () => {
  const m = captureMetrics();
  await fromIp({ ...REPORT, version: "9.9.9" });
  expect(m.of("telemetry_report")).toEqual([["other", "10", "10", "0", "1"]]);
});

const { version: _version, ...noVersion } = REPORT;

it.each([
  ["an extra field", { ...REPORT, address: "abc@x.com" }],
  ["an extra profile", { ...REPORT, profile_counts_bucketed: { ...REPORT.profile_counts_bucketed, admin: 1 } }],
  ["a missing field", noVersion],
  ["a count that is not a bucket", { ...REPORT, inbox_count_bucket: 7 }],
  ["a count as a string", { ...REPORT, inbox_count_bucket: "10" }],
  ["a domain as the version", { ...REPORT, version: "acme.com" }],
  ["another schema", { ...REPORT, schema: 2 }],
  ["an array", [REPORT]],
])("refuses %s", async (_name, body) => {
  const m = captureMetrics();
  const r = await fromIp(body);
  expect([r.status, r.json.error]).toEqual([400, "invalid_telemetry"]);
  expect(m.points).toEqual([]);
});

it("refuses a body over 512 bytes", () => {
  expect(parseReport(JSON.stringify(REPORT))).toEqual(REPORT);
  expect(parseReport(JSON.stringify(REPORT) + " ".repeat(600))).toBeNull();
});

it("never stores the sender's IP, only a salted hash that changes daily", async () => {
  await fromIp(REPORT);
  const keys = (await env.DB.prepare("SELECT key FROM rate_events").all<{ key: string }>()).results.map((r) => r.key);
  expect(keys).toContain(await senderKey(on, IP));
  expect(keys.join(" ")).not.toContain("203.0.113");
  expect(await senderKey(on, IP)).not.toBe(await senderKey(on, IP, new Date(Date.now() + 86_400_000)));
  expect(await senderKey({ ...on, TELEMETRY_IP_SALT: "a" }, IP)).not.toBe(await senderKey({ ...on, TELEMETRY_IP_SALT: "b" }, IP));
});

it("limits each sender per day", async () => {
  await fill((await senderKey(on, IP))!, PER_SENDER_PER_DAY);
  expect((await fromIp(REPORT)).json.error).toBe("rate_limited");
  expect((await fromIp(REPORT, "198.51.100.1")).status).toBe(202);
});

it("limits all senders together per day", async () => {
  await fill("telemetry-all", GLOBAL_PER_DAY);
  expect((await fromIp(REPORT, "198.51.100.2")).json.error).toBe("rate_limited");
});

it("writes nothing to the audit log", async () => {
  await fromIp(REPORT);
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>();
  expect(row!.n).toBe(0);
});

it("is not there unless TELEMETRY_RECEIVER is on", async () => {
  const m = captureMetrics();
  const r = await fromIp(REPORT, IP, { ...env, TELEMETRY_IP_SALT: "test-salt" } as Env);
  expect([r.status, r.json.error]).toEqual([404, "not_found"]);
  expect(m.points).toEqual([]);
  expect(await rateKeys()).toEqual([]);
});

it("caps all senders at 2,000 a day, checked before a sender's own row is written", async () => {
  expect(GLOBAL_PER_DAY).toBe(2000);
  await fill("telemetry-all", GLOBAL_PER_DAY);
  expect((await fromIp(REPORT, "198.51.100.3")).json.error).toBe("rate_limited");
  expect((await rateKeys()).filter((k) => k.startsWith("telemetry-ip:"))).toEqual([]);
});

it("counts only well-formed reports toward any limit", async () => {
  for (const body of [{ nope: 1 }, [REPORT], { ...REPORT, inbox_count_bucket: 7 }]) expect((await fromIp(body)).status).toBe(400);
  expect(await rateKeys()).toEqual([]);
  expect((await fromIp(REPORT)).status).toBe(202);
  expect((await rateKeys()).sort()).toEqual([await senderKey(on, IP), "telemetry-all"].sort());
});

it("fails closed without TELEMETRY_IP_SALT: no per-sender key, the global cap still applies", async () => {
  const unsalted = { ...on, TELEMETRY_IP_SALT: undefined } as Env;
  expect(await senderKey(unsalted, IP)).toBeNull();
  expect((await fromIp(REPORT, IP, unsalted)).status).toBe(202);
  expect(await rateKeys()).toEqual(["telemetry-all"]);
  await fill("telemetry-all", GLOBAL_PER_DAY);
  expect((await fromIp(REPORT, IP, unsalted)).json.error).toBe("rate_limited");
});

it("allows at most 512 bytes", () => {
  const json = JSON.stringify(REPORT);
  expect(parseReport(json + " ".repeat(512 - json.length))).toEqual(REPORT);
  expect(parseReport(json + " ".repeat(513 - json.length))).toBeNull();
});

it("refuses a body over 512 bytes sent without Content-Length", async () => {
  const chunk = new TextEncoder().encode(" ".repeat(400));
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.enqueue(new TextEncoder().encode(JSON.stringify(REPORT)));
      controller.close();
    },
  });
  const request = new Request("https://shellmail.test/v2/telemetry", { method: "POST", body: stream, headers: { "Content-Type": "application/json" }, duplex: "half" } as RequestInit);
  expect(request.headers.get("Content-Length")).toBeNull();
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, on, ctx);
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(400);
  expect(await rateKeys()).toEqual([]);
});
