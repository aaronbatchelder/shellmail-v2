// node --test scripts/*.test.mjs (not run by vitest)
import assert from "node:assert/strict";
import { test } from "node:test";
import { queries, runQuery, summarize } from "./metrics-summary.mjs";

const results = {
  signups: [{ intended_use: "codes", n: "3" }, { intended_use: "unset", n: 1 }],
  codeEmails: [{ purpose: "signup", result: "sent", n: 5 }],
  inboxes: [{ anchored: "true", keep: "false", n: 6 }, { anchored: "false", keep: "true", n: 2 }],
  emailsPerDay: [
    { day: "2026-12-20 00:00:00", outcome: "stored", n: 10 },
    { day: "2026-12-20 00:00:00", outcome: "rejected_unknown_address", n: 2 },
  ],
  codeOutcomes: [{ outcome: "code", n: 8 }, { outcome: "timeout", n: 1 }, { outcome: "ignored_other_domain", n: 1 }],
  codeLatency: [{ median_latency_s: 5, median_wait_s: 2 }],
  forgeries: [{ reason: "spoofed_anchor", n: 4 }],
  forgeriesPrior: [{ reason: "spoofed_anchor", n: 1 }],
  retention: [{ runs: 168, inboxes_purged: 20, inboxes_failed: 0 }],
  canary: [{ outcome: "code", n: 167 }, { outcome: "timeout", n: 1 }],
  funnelSignups: [{ client: "mcp", n: 3 }, { client: "none", n: 1 }],
  funnelFirstInbox: [{ client: "mcp", n: 2 }, { client: "cli", n: 1 }],
  funnelFirstCode: [{ client: "mcp", n: 1 }],
  firstRun: [
    { step: "start_created", n: 10 },
    { step: "demo_issued", n: 9 },
    { step: "demo_code_returned", n: 6 },
    { step: "link_sent", n: 5 },
    { step: "approved", n: 4 },
    { step: "denied", n: 1 },
    { step: "expired_unapproved", n: 3 },
  ],
};

test("summarizes a week", () => {
  const text = summarize(results, { env: "staging", profiles: [{ profile: "sandbox", n: 9 }, { profile: "full", n: 1 }] });
  assert.deepEqual(text.split("\n"), [
    "ShellMail weekly summary: staging, last 7 days (canary traffic excluded except on the Canary line)",
    "Signups: 4 (codes 3, unset 1)",
    "Owner code emails: signup/sent 5",
    "Inboxes created: 8 (anchored 6, keep 2)",
    "Emails received per day:",
    "  2026-12-20  stored 10, rejected_unknown_address 2",
    "wait_for_code: 10 calls, success 88.9% (code or link, out of code, link, timeout, unreadable, no_code_found)",
    "  outcomes: code 8, timeout 1, ignored_other_domain 1",
    "  median delivery latency <= 5s, median wait <= 2s (bucket upper bounds)",
    "Forgeries caught: 4 (prior week 1)  SPIKE: spoofed_anchor 4",
    "Retention: 168 runs, 20 inboxes purged, 0 failed",
    "Canary: 168 wait_for_code calls, 99.4% returned the code",
    "Funnel by client, signup -> first inbox -> first code (directional):",
    "  mcp  3 -> 2 -> 1",
    "  cli  0 -> 1 -> 0",
    "  none  1 -> 0 -> 0",
    "First run (POST /v2/start): started 10 -> demo issued 9 -> demo code read 6 -> link sent 5 -> approved 4; denied 1, expired unapproved 3 (30.0% of started)",
    "Tokens on the default profile (sandbox): 90.0% (9 of 10 active)",
  ]);
});

test("every query reads one dataset, for the last week or the one before", () => {
  for (const [name, sql] of Object.entries(queries("shellmail_v2_staging_events"))) {
    assert.match(sql, /FROM shellmail_v2_staging_events WHERE blob1 = '[a-z_]+'/, name);
    assert.match(sql, /INTERVAL '7' DAY/, name);
    assert.match(sql, /FORMAT JSON$/, name);
  }
});

test("a failed query never shows the token", async () => {
  const fetchImpl = async () => new Response("bad", { status: 403 });
  await assert.rejects(runQuery("SELECT 1", { accountId: "acct", token: "cf_SECRET_TOKEN", fetchImpl }), (error) => {
    assert.match(error.message, /HTTP 403/);
    assert.doesNotMatch(error.message, /cf_SECRET_TOKEN/);
    return true;
  });
});

test("turns quoted numbers into numbers", async () => {
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/acct/analytics_engine/sql");
    assert.equal(init.headers.Authorization, "Bearer cf_SECRET_TOKEN");
    return Response.json({ data: [{ outcome: "code", n: "12" }] });
  };
  assert.deepEqual(await runQuery("SELECT 1", { accountId: "acct", token: "cf_SECRET_TOKEN", fetchImpl }), [{ outcome: "code", n: 12 }]);
});
