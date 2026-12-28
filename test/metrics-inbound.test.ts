import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { call, deliver, deliverRaw, pass, rawEmail, signup, inboxBody } from "./helpers";
import { captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

const newInbox = async (email: string, body: object = { for: "acme.com" }) => {
  const { agent_token } = await signup(email);
  return (await call("POST", "/v2/inboxes", { token: agent_token, body: inboxBody(body) })).json as { inbox_id: string; address: string };
};

it("counts stored mail by verification, parse and flags", async () => {
  const inbox = await newInbox("one@example.com");
  const m = captureMetrics();
  await deliver({ from: "a@acme.com", to: inbox.address, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") });
  await deliver({ from: "a@acme.com", to: inbox.address, subject: "Code", html: `<p>Your code is 482913</p><div style="display:none">x</div>`, auth: pass("acme.com") });
  expect(m.of("email_received")).toEqual([
    ["stored", "true", "false", "false", "false"],
    ["stored", "true", "false", "true", "false"],
  ]);
  expect(m.of("forgery_caught")).toEqual([]);
});

it("counts rejected and deferred mail", async () => {
  const inbox = await newInbox("two@example.com");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // 300 verified messages this hour: the next delivery is deferred.
  await env.DB.prepare(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) " +
      "INSERT INTO messages (id, inbox_id, received_at, sender_verified) SELECT 'em_fill_' || i, ?1, ?2, 1 FROM n",
  ).bind(inbox.inbox_id, new Date().toISOString()).run();
  const m = captureMetrics();
  await deliver({ from: "a@x.com", to: "nobody@shellmail.test", subject: "hi", text: "hi" });
  await expect(deliverRaw(inbox.address, rawEmail({ from: "a@acme.com", to: inbox.address, subject: "s", text: "t", auth: pass("acme.com") }))).rejects.toThrow(/InboxBusy/);
  expect(m.of("email_received")).toEqual([
    ["rejected_unknown_address", "false", "false", "false", "false"],
    ["deferred", "false", "false", "false", "false"],
  ]);
});

it("counts forgeries caught", async () => {
  const anchored = await newInbox("three@example.com");
  const open = await newInbox("four@example.com", {});
  const m = captureMetrics();
  await deliver({ from: "a@acme.com", to: anchored.address, subject: "Code", text: "Your code is 111111" });
  await deliver({ from: "a@acme-c0m.com", to: anchored.address, subject: "Code", text: "Your code is 111111", auth: pass("acme-c0m.com") });
  await deliver({ from: "a@other.com", to: open.address, subject: "Code", text: "Your code is 111111" });
  expect(m.of("forgery_caught")).toEqual([["spoofed_anchor"], ["other_site_code"], ["unverified_code"]]);
});

it("marks the canary's deferred, refused and failed mail synthetic, as well as its stored mail", async () => {
  const { agent_token } = await signup("canary@example.com");
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } })).json as { inbox_id: string; address: string };
  const owner = (await env.DB.prepare("SELECT owner_id FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<{ owner_id: string }>())!.owner_id;
  const canaryEnv = { ...env, CANARY_OWNER_ID: owner } as Env;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const send = async (source: string, rawSize?: number) => {
    const bytes = new TextEncoder().encode(source);
    const message = {
      from: "a@acme.com", to: inbox.address, headers: new Headers(), raw: new Response(bytes).body!,
      rawSize: rawSize ?? bytes.byteLength, setReject() {}, async forward() {}, async reply() {},
    } as unknown as ForwardableEmailMessage;
    const ctx = createExecutionContext();
    await worker.email(message, canaryEnv, ctx).catch(() => undefined);
    await waitOnExecutionContext(ctx);
  };
  const mail = rawEmail({ from: "a@acme.com", to: inbox.address, subject: "s", text: "t", auth: pass("acme.com") });
  const m = captureMetrics();
  await send(mail);
  await send(mail, 50 * 1024 * 1024);
  await env.DB.prepare(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) " +
      "INSERT INTO messages (id, inbox_id, received_at, sender_verified) SELECT 'em_fill_' || i, ?1, ?2, 1 FROM n",
  ).bind(inbox.inbox_id, new Date().toISOString()).run();
  await send(mail);
  expect(m.of("email_received").map((d) => [d[0], d[4]])).toEqual([["stored", "true"], ["rejected_too_large", "true"], ["deferred", "true"]]);
});

it("does not count the canary's mail as a forgery", async () => {
  const { agent_token } = await signup("canary2@example.com");
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } })).json as { inbox_id: string; address: string };
  const owner = (await env.DB.prepare("SELECT owner_id FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<{ owner_id: string }>())!.owner_id;
  const canaryEnv = { ...env, CANARY_OWNER_ID: owner } as Env;
  const bytes = new TextEncoder().encode(rawEmail({ from: "a@acme.com", to: inbox.address, subject: "Code", text: "Your code is 111111" }));
  const message = {
    from: "a@acme.com", to: inbox.address, headers: new Headers(), raw: new Response(bytes).body!,
    rawSize: bytes.byteLength, setReject() {}, async forward() {}, async reply() {},
  } as unknown as ForwardableEmailMessage;
  const m = captureMetrics();
  const ctx = createExecutionContext();
  await worker.email(message, canaryEnv, ctx);
  await waitOnExecutionContext(ctx);
  expect(m.of("email_received").map((d) => d[4])).toEqual(["true"]);
  expect(m.of("forgery_caught")).toEqual([]);
});
