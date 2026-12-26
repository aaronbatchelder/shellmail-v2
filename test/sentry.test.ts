import * as Sentry from "@sentry/cloudflare";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { scrubEvent, scrubText, sentryOptions } from "../src/sentry";
import { VERSION } from "../src/version";

const SECRET = "sma_SENTRY_TEST_SECRET";
const BODY = "BODY_MARKER_sentry";
const INBOX = "ibx_abcdefghijklmnop";
const QUERY = "code=482913";
const DSN = "https://public@o0.ingest.sentry.io/1";
const FORBIDDEN = [SECRET, BODY, INBOX, "482913", "owner@example.com", "example.com", "203.0.113.9", "Authorization", "authorization", "Cookie"];

// Captures what the SDK would send.
export const capture = (sent: string[]): Sentry.CloudflareOptions["transport"] => (options) =>
  Sentry.createTransport(options, async (request) => {
    sent.push(typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body));
    return { statusCode: 200 };
  });

describe("scrubText", () => {
  it("removes secrets, URLs, addresses, ids and long numbers", () => {
    expect(scrubText(`Failed for owner@example.com at https://acme.com/x?t=1 token ${SECRET} code 482913 inbox ${INBOX}`)).toBe(
      "Failed for <email> at <url> token <secret> code <n> inbox :id",
    );
    expect(scrubText("x".repeat(300))).toHaveLength(200);
  });
});

describe("scrubEvent", () => {
  it("keeps the error and route template, and drops everything else", () => {
    const event = {
      event_id: "e1",
      level: "error",
      transaction: `GET /v2/inboxes/${INBOX}/code`,
      exception: {
        values: [{ type: "Error", value: `boom for owner@example.com in ${INBOX}`, stacktrace: { frames: [{ filename: "index.js", function: "f", lineno: 1, vars: { token: SECRET }, context_line: BODY }] } }],
      },
      request: {
        method: "GET",
        url: `https://shellmail.test/v2/inboxes/${INBOX}/code?${QUERY}`,
        query_string: QUERY,
        headers: { Authorization: `Bearer ${SECRET}` },
        cookies: { s: SECRET },
        data: BODY,
        env: { REMOTE_ADDR: "203.0.113.9" },
      },
      user: { email: "owner@example.com", ip_address: "203.0.113.9" },
      extra: { body: BODY },
      contexts: { req: { auth: SECRET } },
      tags: { token: SECRET },
      breadcrumbs: [{ message: BODY }],
    } as unknown as Sentry.ErrorEvent;
    const out = scrubEvent(event);
    const text = JSON.stringify(out);
    for (const s of FORBIDDEN) expect(text).not.toContain(s);
    expect(out).toMatchObject({
      transaction: "GET /v2/inboxes/:id/code",
      exception: { values: [{ type: "Error", value: "boom for <email> in :id", stacktrace: { frames: [{ filename: "index.js", function: "f", lineno: 1 }] } }] },
      request: { method: "GET", url: "https://shellmail.test/v2/inboxes/:id/code" },
    });
  });
});

describe("sentryOptions", () => {
  it("is off without a DSN, collects no user data, and names the release", () => {
    expect(sentryOptions({} as Env).enabled).toBe(false);
    const on = sentryOptions({ SENTRY_DSN: DSN } as Env);
    expect([on.enabled, on.dataCollection?.userInfo, on.release]).toEqual([true, false, VERSION]);
    expect("sendDefaultPii" in on).toBe(false);
  });
});

describe("a captured error", () => {
  it("reaches Sentry with no Authorization header, cookie, body, id or query string", async () => {
    const sent: string[] = [];
    const handler = Sentry.withSentry((env: Env) => ({ ...sentryOptions(env), transport: capture(sent) }), {
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
        throw new Error("boom_sentry_test");
      },
    } satisfies ExportedHandler<Env>);
    const request = new Request(`https://shellmail.test/v2/inboxes/${INBOX}/code?${QUERY}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${SECRET}`, Cookie: `s=${SECRET}`, "Content-Type": "application/json" },
      body: JSON.stringify({ note: BODY, email: "owner@example.com" }),
    });
    const ctx = createExecutionContext();
    await expect(handler.fetch(request, { SENTRY_DSN: DSN } as Env, ctx)).rejects.toThrow("boom_sentry_test");
    await waitOnExecutionContext(ctx);
    const all = sent.join("\n");
    expect(all).toContain("boom_sentry_test"); // not vacuous: the event was sent
    for (const s of FORBIDDEN) expect(all).not.toContain(s);
  });
});
