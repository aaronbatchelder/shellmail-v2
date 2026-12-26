#!/usr/bin/env node
// scripts/metrics-summary.mjs
// Weekly readout of ShellMail's product counters (Workers Analytics Engine, layout in src/metrics.ts)
// and the share of active tokens on the default profile (D1, aggregate counts only).
// Needs CF_ACCOUNT_ID and CF_API_TOKEN (Account Analytics: Read). The token is sent only to the
// Cloudflare API and is never printed. The D1 line runs wrangler, which needs `wrangler login`.
// Usage: node scripts/metrics-summary.mjs [--env production|staging] [--no-d1] [--print-sql]
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const DATASETS = { production: "shellmail_v2_events", staging: "shellmail_v2_staging_events" };
export const DATABASES = { production: "shellmail-v2", staging: "shellmail-v2-staging" };
// Same order as CLIENTS in src/metrics.ts.
const CLIENTS = ["clawhub-skill", "mcp", "cli", "sdk", "other", "none"];

const WEEK = "timestamp > NOW() - INTERVAL '7' DAY";
const PRIOR_WEEK = "timestamp <= NOW() - INTERVAL '7' DAY AND timestamp > NOW() - INTERVAL '14' DAY";

// Counts are SUM(_sample_interval): Analytics Engine may sample, and each row stands for that many points.
// synthetic = 'false' leaves out the canary (blob4 for inbox_created, blob6 for email_received, blob5 for wait_for_code).
export function queries(ds) {
  const byClient = (event, blob) =>
    `SELECT ${blob} AS client, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = '${event}' AND ${WEEK} GROUP BY client ORDER BY n DESC FORMAT JSON`;
  return {
    signups: `SELECT blob2 AS intended_use, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'owner_signup' AND ${WEEK} GROUP BY intended_use ORDER BY n DESC FORMAT JSON`,
    codeEmails: `SELECT blob2 AS purpose, blob3 AS result, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'owner_code_email' AND ${WEEK} GROUP BY purpose, result ORDER BY n DESC FORMAT JSON`,
    inboxes: `SELECT blob2 AS anchored, blob3 AS keep, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'inbox_created' AND blob4 = 'false' AND ${WEEK} GROUP BY anchored, keep FORMAT JSON`,
    emailsPerDay: `SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, blob2 AS outcome, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'email_received' AND blob6 = 'false' AND ${WEEK} GROUP BY day, outcome ORDER BY day, n DESC FORMAT JSON`,
    codeOutcomes: `SELECT blob2 AS outcome, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'wait_for_code' AND blob5 = 'false' AND ${WEEK} GROUP BY outcome ORDER BY n DESC FORMAT JSON`,
    codeLatency: `SELECT quantileExactWeighted(0.5)(double3, _sample_interval) AS median_latency_s, quantileExactWeighted(0.5)(double2, _sample_interval) AS median_wait_s FROM ${ds} WHERE blob1 = 'wait_for_code' AND (blob2 = 'code' OR blob2 = 'link') AND blob5 = 'false' AND ${WEEK} FORMAT JSON`,
    forgeries: `SELECT blob2 AS reason, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'forgery_caught' AND ${WEEK} GROUP BY reason ORDER BY n DESC FORMAT JSON`,
    forgeriesPrior: `SELECT blob2 AS reason, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'forgery_caught' AND ${PRIOR_WEEK} GROUP BY reason ORDER BY n DESC FORMAT JSON`,
    retention: `SELECT SUM(_sample_interval) AS runs, SUM(double2 * _sample_interval) AS inboxes_purged, SUM(double3 * _sample_interval) AS inboxes_failed FROM ${ds} WHERE blob1 = 'retention_run' AND ${WEEK} FORMAT JSON`,
    canary: `SELECT blob2 AS outcome, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'wait_for_code' AND blob5 = 'true' AND ${WEEK} GROUP BY outcome ORDER BY n DESC FORMAT JSON`,
    funnelSignups: byClient("owner_signup", "blob3"),
    funnelFirstInbox: byClient("first_inbox", "blob2"),
    funnelFirstCode: byClient("first_code", "blob2"),
    firstRun: `SELECT blob2 AS step, SUM(_sample_interval) AS n FROM ${ds} WHERE blob1 = 'start_funnel' AND ${WEEK} GROUP BY step FORMAT JSON`,
  };
}

export const PROFILE_SQL = "SELECT profile, COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL GROUP BY profile";

const asNumber = (v) => (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v);

export async function runQuery(sql, { accountId, token, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: sql,
  });
  // The body is Cloudflare's error text about the SQL; it never contains the token.
  if (!res.ok) throw new Error(`Analytics Engine query failed with HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  return (json.data ?? []).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, asNumber(v)])));
}

export function profileCounts(envName) {
  const args = ["wrangler", "d1", "execute", DATABASES[envName], "--remote", "--json", "--command", PROFILE_SQL];
  if (envName === "staging") args.push("--env", "staging");
  const out = JSON.parse(execFileSync("npx", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  return out[0].results;
}

const total = (rows) => rows.reduce((s, r) => s + Number(r.n ?? 0), 0);
const pct = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : "n/a");
const list = (rows, key) => rows.map((r) => `${r[key]} ${Number(r.n)}`).join(", ") || "none";
const countOf = (rows, key, value) => total(rows.filter((r) => r[key] === value));

export function summarize(r, { env, profiles }) {
  const lines = [`ShellMail weekly summary: ${env}, last 7 days (canary traffic excluded except on the Canary line)`];
  lines.push(`Signups: ${total(r.signups)} (${list(r.signups, "intended_use")})`);
  lines.push(`Owner code emails: ${r.codeEmails.map((x) => `${x.purpose}/${x.result} ${Number(x.n)}`).join(", ") || "none"}`);
  lines.push(`Inboxes created: ${total(r.inboxes)} (anchored ${countOf(r.inboxes, "anchored", "true")}, keep ${countOf(r.inboxes, "keep", "true")})`);

  lines.push("Emails received per day:");
  const days = new Map();
  for (const row of r.emailsPerDay) {
    const day = String(row.day).slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), `${row.outcome} ${Number(row.n)}`]);
  }
  for (const [day, counts] of days) lines.push(`  ${day}  ${counts.join(", ")}`);
  if (!days.size) lines.push("  none");

  const ended = ["code", "link", "timeout", "unreadable", "no_code_found"];
  const success = countOf(r.codeOutcomes, "outcome", "code") + countOf(r.codeOutcomes, "outcome", "link");
  const finished = ended.reduce((s, o) => s + countOf(r.codeOutcomes, "outcome", o), 0);
  const lat = r.codeLatency[0] ?? {};
  lines.push(`wait_for_code: ${total(r.codeOutcomes)} calls, success ${pct(success, finished)} (code or link, out of ${ended.join(", ")})`);
  lines.push(`  outcomes: ${list(r.codeOutcomes, "outcome")}`);
  lines.push(`  median delivery latency <= ${lat.median_latency_s ?? "n/a"}s, median wait <= ${lat.median_wait_s ?? "n/a"}s (bucket upper bounds)`);

  const forged = total(r.forgeries);
  const prior = total(r.forgeriesPrior);
  const spike = prior > 0 ? forged > 3 * prior : forged >= 10;
  lines.push(`Forgeries caught: ${forged} (prior week ${prior})${spike ? "  SPIKE" : ""}: ${list(r.forgeries, "reason")}`);

  const ret = r.retention[0] ?? {};
  lines.push(`Retention: ${Number(ret.runs ?? 0)} runs, ${Number(ret.inboxes_purged ?? 0)} inboxes purged, ${Number(ret.inboxes_failed ?? 0)} failed`);

  // Each canary attempt calls wait_for_code once.
  const checks = total(r.canary);
  const passed = countOf(r.canary, "outcome", "code") + countOf(r.canary, "outcome", "link");
  lines.push(`Canary: ${checks} wait_for_code calls, ${pct(passed, checks)} returned the code`);

  lines.push("Funnel by client, signup -> first inbox -> first code (directional):");
  let anyClient = false;
  for (const client of CLIENTS) {
    const steps = [r.funnelSignups, r.funnelFirstInbox, r.funnelFirstCode].map((rows) => countOf(rows, "client", client));
    if (steps.every((n) => n === 0)) continue;
    anyClient = true;
    lines.push(`  ${client}  ${steps.join(" -> ")}`);
  }
  if (!anyClient) lines.push("  none");

  // Stage B's switch-on test (proposal 6.1) reads the expired share, over at least 4 weeks of these.
  const fr = r.firstRun ?? [];
  const step = (name) => countOf(fr, "step", name);
  lines.push(
    `First run (POST /v2/start): started ${step("start_created")} -> demo issued ${step("demo_issued")} -> demo code read ${step("demo_code_returned")} -> ` +
      `link sent ${step("link_sent")} -> approved ${step("approved")}; denied ${step("denied")}, expired unapproved ${step("expired_unapproved")} ` +
      `(${pct(step("expired_unapproved"), step("start_created"))} of started)`,
  );

  if (profiles) {
    const sandbox = countOf(profiles, "profile", "sandbox");
    lines.push(`Tokens on the default profile (sandbox): ${pct(sandbox, total(profiles))} (${sandbox} of ${total(profiles)} active)`);
  } else {
    lines.push("Tokens on the default profile: skipped (--no-d1)");
  }
  return lines.join("\n");
}

async function main() {
  const args = process.argv.slice(2);
  const env = args.includes("--env") ? args[args.indexOf("--env") + 1] : "production";
  if (!DATASETS[env]) throw new Error(`Unknown --env ${env}: use production or staging.`);
  const sql = queries(DATASETS[env]);
  if (args.includes("--print-sql")) {
    for (const [name, q] of Object.entries(sql)) console.log(`-- ${name}\n${q}\n`);
    console.log(`-- profiles (D1)\n${PROFILE_SQL}`);
    return;
  }
  const accountId = process.env.CF_ACCOUNT_ID;
  const token = process.env.CF_API_TOKEN;
  if (!accountId || !token) throw new Error("Set CF_ACCOUNT_ID and CF_API_TOKEN (Account Analytics: Read) in your shell first.");
  const results = {};
  for (const [name, q] of Object.entries(sql)) results[name] = await runQuery(q, { accountId, token });
  const profiles = args.includes("--no-d1") ? null : profileCounts(env);
  console.log(summarize(results, { env, profiles }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
