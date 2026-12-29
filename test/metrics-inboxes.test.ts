import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { signup } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

it("counts created inboxes by anchoring, keep and client, and not refused ones", async () => {
  const { agent_token: token } = await signup();
  const m = captureMetrics();
  await callWith("POST", "/v2/inboxes", { token, body: { any_sender: true } });
  await callWith("POST", "/v2/inboxes", { token, body: { for: "acme.com" }, headers: { "ShellMail-Client": "mcp/1.2.3" } });
  await callWith("POST", "/v2/inboxes", { token, body: { keep: true, any_sender: true }, headers: { "ShellMail-Client": "Evil Agent/1" } });
  await callWith("POST", "/v2/inboxes", { token, body: { ttl: "nonsense", any_sender: true } });
  expect(m.of("inbox_created")).toEqual([
    ["false", "false", "false", "none"],
    ["true", "false", "false", "mcp"],
    ["false", "true", "false", "other"],
  ]);
  // Only the owner's first inbox ever.
  expect(m.of("first_inbox")).toEqual([["none"]]);
});

it("counts a first inbox once, even after the first one is deleted", async () => {
  const { agent_token: token } = await signup();
  const first = (await callWith("POST", "/v2/inboxes", { token, body: { any_sender: true } })).json;
  await callWith("DELETE", `/v2/inboxes/${first.inbox_id}`, { token });
  const m = captureMetrics();
  await callWith("POST", "/v2/inboxes", { token, body: { any_sender: true } });
  expect(m.of("first_inbox")).toEqual([]);
});

it("counts a first inbox exactly once when two are created at the same moment", async () => {
  const { agent_token: token } = await signup("race@example.com");
  const m = captureMetrics();
  const created = await Promise.all([1, 2, 3].map((i) => callWith("POST", "/v2/inboxes", { token, body: { for: `race${i}.com` } })));
  expect(created.map((r) => r.status)).toEqual([201, 201, 201]);
  expect(m.of("first_inbox")).toEqual([["none"]]);
});

it("does not count the canary's first inbox", async () => {
  const { agent_token: token } = await signup("canary-first@example.com");
  const owner = (await env.DB.prepare("SELECT id FROM owners WHERE email = ?").bind("canary-first@example.com").first<{ id: string }>())!.id;
  const m = captureMetrics();
  await callWith("POST", "/v2/inboxes", { token, body: { any_sender: true }, env: { ...env, CANARY_OWNER_ID: owner } as Env });
  expect(m.of("inbox_created").map((d) => d[2])).toEqual(["true"]);
  expect(m.of("first_inbox")).toEqual([]);
});
