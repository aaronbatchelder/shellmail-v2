import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { deliver, pass, signup } from "./helpers";
import { callWith } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

// Statements that exist only to feed a metric: none may run when nothing would be recorded.
const METRIC_ONLY = [/first_inbox_at|SELECT EXISTS \(SELECT 1 FROM inboxes WHERE owner_id = \? AND id != \?\)/, /first_code_at|FROM audit_log WHERE owner_id/, /instr\(flags_json, 'unparsed'\) > 0 LIMIT 1/];

const unbound = { ...env, METRICS: undefined } as Env;

it("runs no metric-only D1 lookups when METRICS is not bound", async () => {
  const { agent_token: token } = await signup("lookups@example.com");
  const prepare = vi.spyOn(env.DB, "prepare");
  const inbox = (await callWith("POST", "/v2/inboxes", { token, body: { for: "acme.com" }, env: unbound })).json;
  expect((await callWith("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token, env: unbound })).status).toBe(200);
  await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") });
  expect((await callWith("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token, env: unbound })).status).toBe(200);
  const sql = prepare.mock.calls.map((c) => String(c[0]));
  for (const re of METRIC_ONLY) expect(sql.filter((s) => re.test(s)), String(re)).toEqual([]);
});

it("still runs them when METRICS is bound", async () => {
  const { agent_token: token } = await signup("lookups-on@example.com");
  const prepare = vi.spyOn(env.DB, "prepare");
  const inbox = (await callWith("POST", "/v2/inboxes", { token, body: { for: "acme.com" } })).json;
  await callWith("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token });
  await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") });
  await callWith("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token });
  const sql = prepare.mock.calls.map((c) => String(c[0]));
  for (const re of METRIC_ONLY) expect(sql.filter((s) => re.test(s)).length, String(re)).toBeGreaterThan(0);
});
