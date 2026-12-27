import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

it("answers /health", async () => {
  const res = await worker.fetch(new Request("https://shellmail.test/health"), env, createExecutionContext());
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, service: "shellmail", status: "ok", domain: "shellmail.test" });
});

it("has the schema applied", async () => {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM owners").first<{ n: number }>();
  expect(row?.n).toBe(0);
});

it("overrides the test bindings", () => {
  expect([env.MAILER_MODE, env.DOMAIN, env.TRUSTED_AUTHSERV_ID]).toEqual(["memory", "shellmail.test", "mx.test"]);
});

// Later tests assume an empty database, so writes must not leak between tests.
describe.sequential("storage isolation", () => {
  it("writes to D1 and R2", async () => {
    await env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('k', 't')").run();
    await env.MAIL.put("leak", "x");
  });

  it("starts the next test empty", async () => {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events").first<{ n: number }>();
    expect(row?.n).toBe(0);
    expect(await env.MAIL.get("leak")).toBeNull();
  });
});
