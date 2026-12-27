import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker, { entries } from "../src/index";
import { rawEmail } from "./helpers";

const DSN = "https://public@o0.ingest.sentry.io/1";
const CLIENT_KEY = "__SENTRY_CLOUDFLARE_CLIENT__";
const g = globalThis as Record<string, unknown>;

afterEach(() => {
  vi.restoreAllMocks();
  delete g[CLIENT_KEY];
});

const message = () => {
  const bytes = new TextEncoder().encode(rawEmail({ from: "a@acme.com", to: "nobody@shellmail.test", subject: "s", text: "t" }));
  return { from: "a@acme.com", to: "nobody@shellmail.test", headers: new Headers(), raw: new Response(bytes).body!, rawSize: bytes.byteLength, setReject() {} } as unknown as ForwardableEmailMessage;
};

async function every(e: Env) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const ctx = createExecutionContext();
  await worker.fetch(new Request("https://shellmail.test/health"), e, ctx);
  await worker.email!(message(), e, ctx);
  await worker.scheduled!(createScheduledController({ cron: "17 * * * *" }), e, ctx);
  await waitOnExecutionContext(ctx);
}

const spies = () => ({
  plain: (["fetch", "email", "scheduled"] as const).map((k) => vi.spyOn(entries.plain, k)),
  sentry: (["fetch", "email", "scheduled"] as const).map((k) => vi.spyOn(entries.sentry, k)),
});

it("without SENTRY_DSN, runs the plain handlers and never starts Sentry", async () => {
  delete g[CLIENT_KEY];
  const s = spies();
  await every({ ...env, SENTRY_DSN: undefined } as Env);
  for (const spy of s.plain) expect(spy).toHaveBeenCalledTimes(1);
  for (const spy of s.sentry) expect(spy).not.toHaveBeenCalled();
  expect(g[CLIENT_KEY]).toBeUndefined();
});

it("with SENTRY_DSN, runs every entry point through Sentry", async () => {
  const s = spies();
  await every({ ...env, SENTRY_DSN: DSN } as Env);
  for (const spy of s.sentry) expect(spy).toHaveBeenCalledTimes(1);
  expect(g[CLIENT_KEY]).toBeDefined();
});
