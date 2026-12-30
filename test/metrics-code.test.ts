import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { call, deliver, deliverRaw, pass, signup, unparsable, inboxBody } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

async function setup(body: object = { for: "acme.com" }) {
  const { agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: inboxBody(body) })).json as { inbox_id: string; address: string };
  return { token: agent_token, inbox };
}

const getCode = (token: string, inboxId: string, headers: Record<string, string> = {}) =>
  callWith("GET", `/v2/inboxes/${inboxId}/code?wait=0`, { token, headers });
const codeEvents = (m: ReturnType<typeof captureMetrics>) => m.points.filter((p) => p.event === "wait_for_code").map(({ dims, doubles }) => ({ dims, doubles }));
const codeMail = (to: string) => deliver({ from: "no-reply@acme.com", to, subject: "Code", text: "Your verification code is 482913", auth: pass("acme.com") });

describe("wait_for_code metrics", () => {
  it("records a code with how long it took from receipt to fetch", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address);
    await env.DB.prepare("UPDATE messages SET received_at = ?").bind(new Date(Date.now() - 7_000).toISOString()).run();
    const m = captureMetrics();
    expect((await getCode(token, inbox.inbox_id)).status).toBe(200);
    expect(codeEvents(m)).toEqual([{ dims: ["code", "0", "10", "false"], doubles: [1, 0, 10] }]);
  });

  it("records a link-only result as link", async () => {
    const { token, inbox } = await setup();
    await deliver({ from: "a@acme.com", to: inbox.address, subject: "Sign in", html: `<a href="https://acme.com/magic?token=abc">Sign in</a>`, auth: pass("acme.com") });
    const m = captureMetrics();
    expect((await getCode(token, inbox.inbox_id)).status).toBe(200);
    expect(codeEvents(m).map((e) => e.dims[0])).toEqual(["link"]);
  });

  it.each([
    ["ignored_other_domain", 409, (to: string) => deliver({ from: "a@acme-c0m.com", to, subject: "Code", text: "Your code is 111111", auth: pass("acme-c0m.com") })],
    ["ignored_unverified", 409, (to: string) => deliver({ from: "a@acme.com", to, subject: "Code", text: "Your code is 111111" })],
    ["no_code_found", 422, (to: string) => deliver({ from: "a@acme.com", to, subject: "Welcome", text: "Welcome aboard", auth: pass("acme.com") })],
    ["held_for_owner", 409, (to: string) => deliver({ from: "a@acme.com", to, subject: "Please verify your device", text: "Verification code: 111111", auth: pass("acme.com") })],
    ["arrived_unrequested", 409, async (to: string) => {
      await env.DB.prepare("UPDATE inboxes SET created_at = '2026-01-01T00:00:00.000Z' WHERE address = ?").bind(to).run();
      await deliver({ from: "a@acme.com", to, subject: "Code", text: "Your code is 111111", auth: pass("acme.com") });
    }],
    ["timeout", 200, async (_to: string) => {}],
    ["unreadable", 200, (to: string) => deliverRaw(to, unparsable(to))],
  ] as const)("records %s", async (outcome, status, send) => {
    const { token, inbox } = await setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await send(inbox.address);
    const m = captureMetrics();
    expect((await getCode(token, inbox.inbox_id)).status).toBe(status);
    expect(codeEvents(m)).toEqual([{ dims: [outcome, "0", "na", "false"], doubles: [1, 0, -1] }]);
    expect(m.of("first_code")).toEqual([]);
  });

  it("records nothing for a request that never waited", async () => {
    const { token } = await setup();
    const m = captureMetrics();
    expect((await getCode(token, "ibx_aaaaaaaaaaaaaaaa")).status).toBe(404);
    expect(codeEvents(m)).toEqual([]);
  });

  it("records an owner's first code once, with its client", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address);
    const m = captureMetrics();
    await getCode(token, inbox.inbox_id, { "ShellMail-Client": "clawhub-skill/1.0.0" });
    await getCode(token, inbox.inbox_id, { "ShellMail-Client": "clawhub-skill/1.0.0" });
    expect(m.of("first_code")).toEqual([["clawhub-skill"]]);
  });
});

describe("first_code", () => {
  it("is not counted for the canary", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address);
    const owner = (await env.DB.prepare("SELECT owner_id FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<{ owner_id: string }>())!.owner_id;
    const m = captureMetrics();
    const r = await callWith("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token, env: { ...env, CANARY_OWNER_ID: owner } as Env });
    expect(r.status).toBe(200);
    expect(codeEvents(m).map((e) => e.dims[3])).toEqual(["true"]);
    expect(m.of("first_code")).toEqual([]);
  });

  it("is counted once per owner even after the audit log is pruned, and once under concurrency", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address);
    const m = captureMetrics();
    await Promise.all([getCode(token, inbox.inbox_id), getCode(token, inbox.inbox_id), getCode(token, inbox.inbox_id)]);
    expect(m.of("first_code")).toEqual([["none"]]);
    await env.DB.prepare("DELETE FROM audit_log").run();
    await getCode(token, inbox.inbox_id);
    expect(m.of("first_code")).toEqual([["none"]]);
  });
});

it("records an unknown latency as na, not as the largest bucket", async () => {
  const { token, inbox } = await setup();
  await codeMail(inbox.address);
  await env.DB.prepare("UPDATE messages SET received_at = 'not a time'").run();
  const m = captureMetrics();
  expect((await getCode(token, inbox.inbox_id)).status).toBe(200);
  expect(codeEvents(m)).toEqual([{ dims: ["code", "0", "na", "false"], doubles: [1, 0, -1] }]);
});
