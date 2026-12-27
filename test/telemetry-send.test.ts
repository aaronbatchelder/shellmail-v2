import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { parseReport } from "../src/api/telemetry";
import { DEFAULT_TELEMETRY_URL, TELEMETRY_CRON, buildReport, sendTelemetry } from "../src/telemetry";
import { VERSION } from "../src/version";
import { call, signup } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const recorder = (status = 202) => {
  const sent: { url: string; body: string }[] = [];
  const fetcher = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body) });
    return new Response("{}", { status });
  }) as typeof fetch;
  return { sent, fetcher };
};

it("is off by default, and the weekly cron then sends nothing", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  expect(await sendTelemetry(env)).toBe("off");
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ cron: TELEMETRY_CRON }), env, ctx);
  await waitOnExecutionContext(ctx);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("when on, sends bucketed counts only, to the default endpoint", async () => {
  const { agent_token } = await signup("self-host@example.com");
  for (let i = 0; i < 3; i++) await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } });
  const { sent, fetcher } = recorder();
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await sendTelemetry({ ...env, TELEMETRY: "on" }, fetcher)).toBe("sent");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe(DEFAULT_TELEMETRY_URL);
  expect(JSON.parse(sent[0]!.body)).toEqual({ schema: 1, version: VERSION, inbox_count_bucket: 10, profile_counts_bucketed: { sandbox: 1, reader: 0, full: 0 } });
  for (const s of ["@", "acme", "self-host", "shellmail.test", "ibx_", "own_", "tok_"]) expect(sent[0]!.body).not.toContain(s);
});

it("uses TELEMETRY_URL when set, and never throws when the endpoint is down", async () => {
  const { sent, fetcher } = recorder(503);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await sendTelemetry({ ...env, TELEMETRY: "on", TELEMETRY_URL: "https://telemetry.example/in" }, fetcher)).toBe("failed");
  expect(sent[0]!.url).toBe("https://telemetry.example/in");
  const down = (async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
  expect(await sendTelemetry({ ...env, TELEMETRY: "on" }, down)).toBe("failed");
});

it("builds a report the hosted route accepts", async () => {
  const report = await buildReport(env.DB);
  expect(parseReport(JSON.stringify(report))).toEqual(report);
});
