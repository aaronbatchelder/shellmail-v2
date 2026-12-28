import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { EVENTS } from "../src/metrics";
import { runRetention } from "../src/retention";
import { deliver, deliverRaw, pass, signup, unparsable } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

// The ids and secrets this service makes: a prefix and 16 base32 characters (src/lib/crypto.ts).
const ID = /\b(?:ibx|em|tok|own|ex)_[a-z2-7]{16}\b|\bsm[aot]_/;

it("records only vocabulary values, and nothing from the mail, across a whole session", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const m = captureMetrics();
  const client = { "ShellMail-Client": "mcp/9.8.7" };
  const { agent_token: token } = await signup("sweep-owner@example.com");
  const anchored = (await callWith("POST", "/v2/inboxes", { token, body: { for: "acme-cloud.io" }, headers: client })).json;
  const kept = (await callWith("POST", "/v2/inboxes", { token, body: { keep: true, any_sender: true } })).json;

  await deliver({ from: "x_evil@acme-cloud-io.com", fromName: "X_EVIL_NAME", to: anchored.address, subject: "X_EVIL_SUBJECT", text: "Your code is 987654", auth: pass("acme-cloud-io.com") });
  await deliver({ from: "spoof@acme-cloud.io", to: anchored.address, subject: "X_EVIL_SUBJECT", text: "Your code is 987654" });
  await deliverRaw(kept.address, unparsable(kept.address));
  await deliver({ from: "a@x-evil-other.com", to: "nobody@shellmail.test", subject: "X_EVIL_SUBJECT", text: "hi" });
  await callWith("GET", `/v2/inboxes/${anchored.inbox_id}/code?wait=0`, { token, headers: client });
  await deliver({ from: "no-reply@acme-cloud.io", to: anchored.address, subject: "Verify", text: "Your code is 482913", auth: pass("acme-cloud.io") });
  await callWith("GET", `/v2/inboxes/${anchored.inbox_id}/code?wait=0`, { token, headers: client });
  await callWith("GET", `/v2/inboxes/${kept.inbox_id}/code?wait=0`, { token });
  await callWith("POST", "/v2/telemetry", {
    body: { schema: 1, version: "2.0.0", inbox_count_bucket: 10, profile_counts_bucketed: { sandbox: 1, reader: 0, full: 0 } },
    headers: { "CF-Connecting-IP": "203.0.113.9" },
    env: { ...env, TELEMETRY_RECEIVER: "on", TELEMETRY_IP_SALT: "sweep-salt" } as Env,
  });
  await runRetention(env);

  // Not vacuous: every hook fired.
  expect(new Set(m.points.map((p) => p.event))).toEqual(
    new Set(["owner_code_email", "owner_signup", "inbox_created", "first_inbox", "email_received", "forgery_caught", "wait_for_code", "first_code", "retention_run", "telemetry_report"]),
  );
  for (const p of m.points) {
    const allowed = Object.values(EVENTS[p.event as keyof typeof EVENTS]).map((values) => (values as readonly unknown[]).map(String));
    expect(p.dims, p.event).toHaveLength(allowed.length);
    p.dims.forEach((v, i) => expect(allowed[i], `${p.event} dimension ${i}`).toContain(v));
  }
  const recorded = JSON.stringify(m.points);
  expect(recorded).not.toMatch(ID);
  for (const s of ["@", "acme", "evil", "example", "shellmail", "987654", "482913", "9.8.7", "203.0.113", anchored.address, kept.address]) {
    expect(recorded).not.toContain(s);
  }
});
