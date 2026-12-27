import * as Sentry from "@sentry/cloudflare";
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { getMailer, memoryOutbox } from "../src/mailer";
import { runRetention } from "../src/retention";
import { report, scrubEvent, scrubText, sentryOptions, sentryTest } from "../src/sentry";
import { VERSION } from "../src/version";
import { call } from "./helpers";
import { callWith } from "./metrics-helpers";

const SECRET = "sma_SENTRY_TEST_SECRET";
const BODY = "BODY_MARKER_sentry";
const INBOX = "ibx_abcdefghijklmnop";
const QUERY = "code=482913";
const DSN = "https://public@o0.ingest.sentry.io/1";
const FORBIDDEN = [SECRET, BODY, INBOX, "482913", "owner@example.com", "example.com", "203.0.113.9", "Authorization", "authorization", "Cookie"];

// SDK 11 keeps one client per isolate, made by the first invocation with that invocation's options (in
// production every invocation has the same env, so they agree). Tests change the env between calls, so a
// test that needs Sentry on drops the cached client first. The global key is the SDK's own (pinned version).
const freshSentryClient = () => {
  delete (globalThis as Record<string, unknown>).__SENTRY_CLOUDFLARE_CLIENT__;
};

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

  it("removes session secrets and session ids (POST /v2/start)", () => {
    expect(scrubText(`poll sms_${"a".repeat(32)} for ses_abcdefghijklmnop`)).toBe("poll <secret> for :id");
  });

  it("removes sent-message, thread and webhook ids (Phase 2)", () => {
    expect(scrubText("reply snt_abcdefghijklmnop in th_abcdefghijklmnop via whk_abcdefghijklmnop")).toBe("reply :id in :id via :id");
  });

  it("removes v1-style sm_ agent tokens", () => {
    expect(scrubText(`auth sm_${"b".repeat(32)} failed`)).toBe("auth <secret> failed");
  });
});

describe("scrubEvent", () => {
  it("keeps the error and route template, and drops everything else", () => {
    const event = {
      event_id: "e1",
      level: "error",
      transaction: `GET /v2/inboxes/${INBOX}/code`,
      exception: {
        values: [{ type: "TypeError", value: `boom for owner@example.com in ${INBOX}`, stacktrace: { frames: [{ filename: "index.js", function: "f", lineno: 1, vars: { token: SECRET }, context_line: BODY }] } }],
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
      transaction: "GET /v2/inboxes/:param/code",
      exception: { values: [{ type: "TypeError", value: "boom for <email> in :id", stacktrace: { frames: [{ filename: "index.js", function: "f", lineno: 1 }] } }] },
      request: { method: "GET", url: "https://shellmail.test/v2/inboxes/:param/code" },
    });
  });
});

describe("error messages", () => {
  const valueOf = (type: string, value: string) => scrubEvent({ exception: { values: [{ type, value }] } } as unknown as Sentry.ErrorEvent).exception!.values![0]!;
  it("keeps a scrubbed message only for error types whose messages describe code, not data", () => {
    expect(valueOf("TypeError", "Cannot read properties of undefined (reading 'x')").value).toBe("Cannot read properties of undefined (reading 'x')");
    expect(valueOf("RangeError", "Invalid time value").value).toBe("Invalid time value");
    expect(valueOf("Error", "inbound_transient_failure: TypeError").value).toBe("inbound_transient_failure: TypeError");
  });
  it.each([
    ["Error", "D1_ERROR: UNIQUE constraint failed for X_EVIL owner@example.com"],
    ["SyntaxError", `Unexpected token 'X', "X_EVIL body" is not valid JSON`],
    ["MyLibraryError", "X_EVIL"],
  ])("sends only the type and a constant message for %s", (type, value) => {
    expect(valueOf(type, value)).toEqual({ type, value: "message withheld", mechanism: undefined, stacktrace: undefined });
  });
});

describe("route templates", () => {
  it("templates the approval pages' codes and links", () => {
    const out = scrubEvent({
      transaction: "POST /go/link/abcdefghijklmnopqrstuvwxyz234567",
      request: { method: "GET", url: "https://shellmail.test/go/WXYZ-BCDF?email=owner%40example.com" },
    } as unknown as Sentry.ErrorEvent);
    expect(out.transaction).toBe("POST /go/link/:param");
    expect(out.request!.url).toBe("https://shellmail.test/go/:param");
    expect(scrubEvent({ transaction: "POST /v2/start/poll" } as unknown as Sentry.ErrorEvent).transaction).toBe("POST /v2/start/poll");
    expect(scrubEvent({ transaction: "POST /v2/demo/send" } as unknown as Sentry.ErrorEvent).transaction).toBe("POST /v2/demo/send");
  });

  it("replaces every path segment that is not part of a route with :param, addresses included", () => {
    const out = scrubEvent({
      transaction: "GET /v2/inboxes/owner@example.com/code",
      request: { method: "GET", url: "https://shellmail.test/v2/inboxes/owner%40example.com/emails/482913/x_evil?y=1" },
    } as unknown as Sentry.ErrorEvent);
    expect(out.transaction).toBe("GET /v2/inboxes/:param/code");
    expect(out.request!.url).toBe("https://shellmail.test/v2/inboxes/:param/emails/:param/:param");
    const unknownRoute = scrubEvent({ transaction: "POST /acme.com/owner@example.com", request: { url: "not a url owner@example.com" } } as unknown as Sentry.ErrorEvent);
    expect(unknownRoute.transaction).toBe("POST /:param/:param");
    expect(JSON.stringify(unknownRoute)).not.toMatch(/acme|example|owner@/);
  });
});

describe("sentryOptions", () => {
  it("is off without a DSN, collects no user data, and names the release", () => {
    expect(sentryOptions({} as Env).enabled).toBe(false);
    const on = sentryOptions({ SENTRY_DSN: DSN } as Env);
    expect([on.enabled, on.dataCollection?.userInfo, on.release]).toEqual([true, false, VERSION]);
    expect("sendDefaultPii" in on).toBe(false);
  });

  // The Fetch integration would add sentry-trace and baggage (DSN public key, org id) to every outgoing fetch,
  // the telemetry report and the mail provider included.
  it("adds no trace headers to outgoing requests", () => {
    const on = sentryOptions({ SENTRY_DSN: DSN } as Env);
    expect(on.tracePropagationTargets).toEqual([]);
    type Named = { name: string };
    const defaults = ["Dedupe", "EventFilters", "Fetch", "LinkedErrors"].map((name) => ({ name }));
    const kept = (on.integrations as unknown as (d: Named[]) => Named[])(defaults).map((i) => i.name);
    expect(kept).toEqual(["EventFilters", "LinkedErrors"]);
  });
});

describe("a captured error", () => {
  it("reaches Sentry with no Authorization header, cookie, body, id or query string", async () => {
    const sent: string[] = [];
    freshSentryClient();
    const handler = Sentry.withSentry((env: Env) => ({ ...sentryOptions(env), transport: capture(sent) }), {
      async fetch(_request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
        throw new TypeError("boom_sentry_test");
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

describe("reporting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sentryTest.transport = undefined;
    // Don't leave a client with a DSN and the capturing transport for the next test.
    freshSentryClient();
  });

  it("reports unexpected API errors, but not ApiErrors", async () => {
    const error = vi.spyOn(report, "error").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call("POST", "/v2/owners", { body: { email: "not-an-email" } })).status).toBe(400);
    expect(error).not.toHaveBeenCalled();
    vi.spyOn(memoryOutbox, "push").mockImplementation(() => {
      throw new Error("boom");
    });
    expect((await call("POST", "/v2/owners", { body: { email: "a@example.com" } })).status).toBe(500);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("reports a failed Resend send by name only", async () => {
    const message = vi.spyOn(report, "message").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 500 }));
    const mailer = getMailer({ MAILER_MODE: "resend", RESEND_API_KEY: "re_test", DOMAIN: "shellmail.test" } as Env);
    await expect(mailer.send({ to: "a@example.com", subject: "s", text: "t" })).rejects.toMatchObject({ code: "mail_send_failed" });
    expect(message.mock.calls).toEqual([["mail_send_failed"]]);
  });

  it("reports a missing Resend key", () => {
    const message = vi.spyOn(report, "message").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => getMailer({ MAILER_MODE: "resend" } as Env)).toThrow();
    expect(message.mock.calls).toEqual([["mailer_misconfigured"]]);
  });

  // End to end through the real Worker: each concurrent request's error reaches Sentry once, after awaits,
  // on its own request's client.
  const events = (sent: string[]) => sent.filter((s) => s.includes('"type":"event"'));

  it("sends one scrubbed event per failing request, for concurrent requests", async () => {
    const sent: string[] = [];
    freshSentryClient();
    sentryTest.transport = capture(sent);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(memoryOutbox, "push").mockImplementation((mail) => {
      throw new TypeError(`boom_${mail.to.split("@")[0]}`);
    });
    const live = { ...env, SENTRY_DSN: DSN } as Env;
    const post = (email: string) => callWith("POST", "/v2/owners", { body: { email }, headers: { Authorization: `Bearer ${SECRET}` }, env: live });
    expect((await Promise.all([post("first@example.com"), post("second@example.com")])).map((r) => r.status)).toEqual([500, 500]);
    const sentEvents = events(sent);
    expect(sentEvents).toHaveLength(2);
    expect(sentEvents.filter((e) => e.includes("boom_first"))).toHaveLength(1);
    expect(sentEvents.filter((e) => e.includes("boom_second"))).toHaveLength(1);
    for (const s of FORBIDDEN) expect(sent.join("\n")).not.toContain(s);
  });

  it("sends one mail_send_failed event per failing signup, for concurrent requests", async () => {
    const sent: string[] = [];
    freshSentryClient();
    sentryTest.transport = capture(sent);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 500 }));
    const live = { ...env, SENTRY_DSN: DSN, MAILER_MODE: "resend", RESEND_API_KEY: "re_test" } as Env;
    const post = (email: string) => callWith("POST", "/v2/owners", { body: { email }, env: live });
    expect((await Promise.all([post("first@example.com"), post("second@example.com")])).map((r) => r.status)).toEqual([502, 502]);
    expect(events(sent).filter((e) => e.includes("mail_send_failed"))).toHaveLength(2);
  });
});

describe("retention failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sentryTest.transport = undefined;
    freshSentryClient();
  });

  const failStep = () => {
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("DELETE FROM owner_codes WHERE expires_at")) throw new Error("d1 down X_EVIL");
      return prepare(sql);
    });
  };

  it("reports a failed retention step by name, with the step from a closed list", async () => {
    const message = vi.spyOn(report, "message").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    failStep();
    await runRetention(env);
    expect(message.mock.calls).toEqual([["retention_step_failed", { step: "owner_codes" }]]);
  });

  it("keeps the step tag, and only an allowed step, in the event", () => {
    const tags = (step: string) => scrubEvent({ message: "retention_step_failed", tags: { step, token: SECRET } } as unknown as Sentry.ErrorEvent).tags;
    expect(tags("audit")).toEqual({ step: "audit" });
    expect(tags("owner@example.com")).toBeUndefined();
  });

  // Sentry groups messages by text, not tags: each step gets its own issue only through the fingerprint.
  it("fingerprints a failed step by name and step, and drops any other fingerprint", () => {
    const fp = (o: object) => scrubEvent({ message: "retention_step_failed", ...o } as unknown as Sentry.ErrorEvent).fingerprint;
    expect(fp({ tags: { step: "audit" }, fingerprint: ["x"] })).toEqual(["retention_step_failed", "audit"]);
    expect(fp({ fingerprint: [SECRET] })).toBeUndefined();
    expect(fp({ tags: { step: SECRET }, fingerprint: [SECRET] })).toBeUndefined();
  });

  it("sends each failed step with its own fingerprint", () => {
    const capture = vi.spyOn(Sentry, "captureMessage").mockImplementation(() => "");
    report.message("retention_step_failed", { step: "inboxes" });
    expect(capture.mock.calls[0]![1]).toMatchObject({ tags: { step: "inboxes" }, fingerprint: ["retention_step_failed", "inboxes"] });
  });

  it("reaches Sentry from the scheduled handler, after the run finishes", async () => {
    const sent: string[] = [];
    freshSentryClient();
    sentryTest.transport = capture(sent);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    failStep();
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: "17 * * * *" }), { ...env, SENTRY_DSN: DSN } as Env, ctx);
    await waitOnExecutionContext(ctx);
    const all = sent.join("\n");
    expect(all).toContain("retention_step_failed");
    expect(all).toContain('"step":"owner_codes"');
    expect(all).not.toContain("X_EVIL");
  });
});
