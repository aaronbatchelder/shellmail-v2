# ShellMail v2 Phase 1.5 (Analytics and monitoring) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Know whether ShellMail v2 works and how it is used, without ever recording email content. That means content-free product counters (including which client channel people come through), an end-to-end canary that pages on failure, scrubbed error reports, written alert rules, a weekly readout, and opt-in self-host telemetry.

**Architecture:** A `track()` helper writes counters to Workers Analytics Engine through an optional `METRICS` binding. Every event name, dimension value and numeric value comes from a closed list, enforced by TypeScript and again at runtime. Writes are synchronous `writeDataPoint` calls that never throw. Any extra D1 lookup a hook needs runs in `waitUntil`, after the response. Hooks sit in the existing code paths (signup, inbox creation, inbound, `wait_for_code`, retention). Clients identify their channel with a `ShellMail-Client` header, which is reduced to a closed list. A separate canary Worker in `canary/` checks the public API end to end on a cron. It retries once before reporting failure, then pings a Better Stack heartbeat (`/fail` on failure); a missed heartbeat also pages. `@sentry/cloudflare` wraps the Worker and stays off unless `SENTRY_DSN` is set. An allowlist `beforeSend` keeps only the error type, a regex-scrubbed message, the stack and route templates. A Node script reads the counters back through the Analytics Engine SQL API. Self-hosters can opt in to a weekly bucketed report. The hosted Worker accepts it on a strictly validated public route that keeps only a salted, daily-rotating hash of the IP for rate limiting.

**Tech Stack:** TypeScript, Cloudflare Workers, Workers Analytics Engine (binding plus SQL API), D1, Hono, `@sentry/cloudflare` 11.x, Resend (a separate account for the canary), Better Stack (uptime, heartbeat, status page), Vitest with `@cloudflare/vitest-plugin`, `node:test` for the readout script.

**Spec:** `docs/superpowers/specs/2026-12-25-shellmail-v2-design.md` (section 12.7 production canary; the new section 16 "Observability" is written in Task 18).

**Base branch:** `p1/7-signature-hardening`. Its inbound changes (`verifySender`, unsigned subjects stored as null, `pass()` now carries `header.s` and `h=`) are assumed throughout. Tests deliver verified mail only through `pass()` and `deliver()` from `test/helpers.ts`.

**Ground rules for the implementer:**
- Clean rewrite: never open or copy code from `~/shellmail` (v1). See `PROVENANCE.md`.
- Follow @workers-best-practices for Worker code.
- End every commit message with: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- **Nothing from an email, and no address, domain, id, code, IP or free text, goes into a metric, a log line you add, a Sentry event or a telemetry report.** Dimensions are enums, booleans and small fixed buckets only.
- **Insertion points are named by function, not line number.** Other branches are editing `src/inbound/*`, `src/api/*` and `migrations/` right now. If the code around an insertion point has changed, keep the intent of the change. If you can't tell where it goes, stop and ask the controller.
- This plan adds no migration.
- **Do not create accounts, deploy, or run `wrangler secret put`.** Aaron creates every account and runs every secret and deploy command in his own Terminal (Task 14). Verify builds with `--dry-run` only.
- Tests run in `@cloudflare/vitest-plugin`. Import `env` from `cloudflare:workers`, as the existing tests do.

**Out of scope:** dashboards, automated alerting on Analytics Engine numbers (the weekly readout covers that, see `docs/alerts.md`), tracing, log drains, per-message delete, the clients themselves (phase 4; they only need to send the header defined in Task 2).

---

## File structure

```
src/metrics.ts                  NEW  Closed vocabulary (events, dimensions, values), track(), bucket(), isSynthetic(), write seam
src/client.ts                   NEW  ShellMail-Client header -> closed channel list
src/version.ts                  NEW  VERSION and KNOWN_VERSIONS
src/inbound/forgery.ts          NEW  Pure: which forgery a stored message is, if any
src/api/code-metrics.ts         NEW  Wraps waitForCode: outcome, wait and latency buckets, first_code
src/sentry.ts                   NEW  Sentry options, allowlist + regex scrubber, report seam, test transport seam
src/api/telemetry.ts            NEW  POST /v2/telemetry: strict parse, hashed-IP and global rate limits, track()
src/telemetry.ts                NEW  Opt-in weekly report from a self-hosted deployment
src/env.ts                      MOD  METRICS, CANARY_OWNER_ID, SENTRY_*, TELEMETRY*, TELEMETRY_IP_SALT (all optional)
src/index.ts                    MOD  withSentry wrapper; weekly telemetry cron
src/api/owners.ts               MOD  issueCode, verifyOwner: owner_code_email, owner_signup
src/api/inboxes.ts              MOD  createInbox: inbox_created, first_inbox
src/api/router.ts               MOD  withCodeMetrics(waitForCode); POST /v2/telemetry
src/api/app.ts                  MOD  createApp onError: report unexpected errors
src/inbound/handler.ts          MOD  handleEmail: email_received, forgery_caught
src/retention.ts                MOD  runRetention: retention_run
src/mailer.ts                   MOD  getMailer: report send failures to Sentry
src/policy.ts                   MOD  ROUTES: "POST /v2/telemetry" public
wrangler.jsonc                  MOD  analytics_engine_datasets, SENTRY_ENVIRONMENT, weekly cron
vitest.config.ts                MOD  also collect canary/test
tsconfig.json                   MOD  include canary
package.json                    MOD  @sentry/cloudflare; test:scripts
canary/wrangler.jsonc           NEW  Canary Worker: fresh (production) and fixed (staging)
canary/src/canary.ts            NEW  runCanary(): two attempts, then heartbeat or heartbeat/fail
canary/src/index.ts             NEW  scheduled entry point
canary/test/canary.test.ts      NEW  Canary logic against a fake API, Resend and heartbeat
scripts/metrics-summary.mjs     NEW  Weekly readout (Analytics Engine SQL API + D1 profile counts)
scripts/metrics-summary.test.mjs NEW node:test for the readout
docs/alerts.md                  NEW  Alert rules: signal, threshold, where it pages
docs/monitoring-setup.md        NEW  Manual checklists for Aaron
README.md                       MOD  Telemetry section; ShellMail-Client header
docs/superpowers/specs/2026-12-25-shellmail-v2-design.md  MOD  section 16 Observability; 12.7; 14
test/metrics.test.ts            NEW  track() unit tests and the vocabulary check
test/client.test.ts             NEW
test/metrics-helpers.ts         NEW  captureMetrics(), callWith() (kept out of test/helpers.ts, which other branches edit)
test/metrics-owners.test.ts     NEW
test/metrics-inboxes.test.ts    NEW
test/forgery.test.ts            NEW
test/metrics-inbound.test.ts    NEW
test/metrics-code.test.ts       NEW
test/metrics-retention.test.ts  NEW
test/metrics-sweep.test.ts      NEW  Whole session: every point in the vocabulary, nothing from the mail
test/sentry.test.ts             NEW
test/telemetry-route.test.ts    NEW
test/telemetry-send.test.ts     NEW
test/wait-for-code.test.ts      MOD  statement count 35 -> 36 (Task 6)
test/policy-matrix.test.ts      MOD  MATRIX and BODIES rows for POST /v2/telemetry
```

### Analytics Engine data layout (the contract between `src/metrics.ts` and the readout)

Every data point is laid out as follows:
- `index1` and `blob1`: the event name.
- `blob2` onwards: the event's dimensions, in the order declared in `EVENTS`.
- `double1`: always 1.
- `double2` onwards: the event's values, in the order declared in `VALUES`.

Booleans are the strings `"true"` and `"false"`, and numbers in blobs are decimal strings. New dimensions are only ever appended, never reordered.

| Event | blob2 | blob3 | blob4 | blob5 | blob6 | double2… |
|---|---|---|---|---|---|---|
| `owner_signup` | intended_use | client | | | | |
| `owner_code_email` | purpose | result | | | | |
| `inbox_created` | anchored | keep | synthetic | client | | |
| `first_inbox` | client | | | | | |
| `email_received` | outcome | verified | unparsed | flagged | synthetic | |
| `forgery_caught` | reason | | | | | |
| `wait_for_code` | outcome | waited_s | latency_s | synthetic | | waited_s, latency_s (-1 = none) |
| `first_code` | client | | | | | |
| `retention_run` | had_failures | | | | | inboxes_purged, inboxes_failed, codes_deleted, rate_events_deleted, audit_deleted |
| `telemetry_report` | version | inboxes | sandbox_tokens | reader_tokens | full_tokens | |

- `synthetic` is `true` for traffic from the canary's owner (`CANARY_OWNER_ID`), so the readout can leave it out of usage numbers.
- `client` is one of `clawhub-skill`, `mcp`, `cli`, `sdk`, `other` (header present but not one of these) or `none` (no header).
- `first_inbox` is an owner's first inbox ever. `first_code` is an owner's first successful `wait_for_code` within the audit log's retention (90 days by default).

Datasets: `shellmail_v2_events` (production) and `shellmail_v2_staging_events` (staging). Analytics Engine creates a dataset on its first write.

---

### Task 1: Metrics module

**Files:**
- Create: `src/version.ts`, `src/metrics.ts`, `test/metrics.test.ts`
- Modify: `src/env.ts`, `wrangler.jsonc`

- [ ] **Step 1: Write the failing test**

Create `test/metrics.test.ts`:

```ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { EVENTS, LATENCY_BUCKETS, WAIT_BUCKETS, bucket, isSynthetic, metricsSink, track } from "../src/metrics";

afterEach(() => vi.restoreAllMocks());

const withBinding = () => {
  const writeDataPoint = vi.fn();
  return { env: { METRICS: { writeDataPoint } } as unknown as Env, writeDataPoint };
};

const RETENTION = { inboxes_purged: 2, inboxes_failed: 1, codes_deleted: 0, rate_events_deleted: 5, audit_deleted: 0 };

describe("track", () => {
  it("writes the event and its dimensions in declared order", () => {
    const { env: e, writeDataPoint } = withBinding();
    track(e, "inbox_created", { anchored: true, keep: false, synthetic: false, client: "mcp" });
    expect(writeDataPoint).toHaveBeenCalledWith({ indexes: ["inbox_created"], blobs: ["inbox_created", "true", "false", "false", "mcp"], doubles: [1] });
  });

  it("writes an event's values after the count", () => {
    const { env: e, writeDataPoint } = withBinding();
    track(e, "retention_run", { had_failures: true }, RETENTION);
    expect(writeDataPoint).toHaveBeenCalledWith({ indexes: ["retention_run"], blobs: ["retention_run", "true"], doubles: [1, 2, 1, 0, 5, 0] });
  });

  it("is a no-op without a METRICS binding", () => {
    expect(() => track({} as Env, "owner_signup", { intended_use: "codes", client: "none" })).not.toThrow();
  });

  it("never throws, even when the binding does", () => {
    const e = { METRICS: { writeDataPoint: () => { throw new Error("down"); } } } as unknown as Env;
    expect(() => track(e, "owner_signup", { intended_use: "codes", client: "none" })).not.toThrow();
  });

  it("drops a point with any dimension or value outside the allowed set, and logs nothing of it", () => {
    const write = vi.spyOn(metricsSink, "write");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    track(env, "inbox_created", { anchored: "acme.com" as unknown as boolean, keep: false, synthetic: false, client: "none" });
    track(env, "owner_signup", { intended_use: "owner@example.com" as "codes", client: "none" });
    track(env, "first_code", { client: "my-agent/1.0" as "mcp" });
    track(env, "owner_signup", { intended_use: "codes", client: "none", subject: "hello" } as unknown as { intended_use: "codes"; client: "none" });
    track(env, "email_subject" as "first_code", { client: "none" });
    // Values: only declared buckets for wait_for_code; only non-negative integers for counts.
    track(env, "wait_for_code", { outcome: "code", waited_s: 5, latency_s: "na", synthetic: false }, { waited_s: 7 as 5, latency_s: -1 });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: Number.NaN });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: -1 });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: 1.5 });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: 482913_000 });
    expect(write).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(10);
    const logged = JSON.stringify(warn.mock.calls);
    for (const s of ["acme.com", "owner@example.com", "my-agent", "hello", "email_subject", "482913"]) expect(logged).not.toContain(s);
  });

  it("rejects values outside the vocabulary at compile time", () => {
    // Never run: `npm run typecheck` fails if any of these compiles.
    const neverRun = () => {
      // @ts-expect-error a domain is not a dimension value
      track(env, "inbox_created", { anchored: "acme.com", keep: false, synthetic: false, client: "none" });
      // @ts-expect-error free text is not a client
      track(env, "first_inbox", { client: "my-agent" });
      // @ts-expect-error not an event
      track(env, "email_subject", {});
      // @ts-expect-error retention_run needs its counts
      track(env, "retention_run", { had_failures: false });
      // @ts-expect-error 7 is not a wait bucket
      track(env, "wait_for_code", { outcome: "code", waited_s: 5, latency_s: "na", synthetic: false }, { waited_s: 7, latency_s: -1 });
    };
    expect(neverRun).toBeTypeOf("function");
  });

  it("has only short tokens in its vocabulary: no address, domain or free text can be in it", () => {
    for (const dims of Object.values(EVENTS)) {
      for (const values of Object.values(dims)) {
        for (const v of values as readonly unknown[]) expect(String(v)).toMatch(/^(?:[a-z0-9_-]{1,24}|\d{1,3}\.\d{1,3}\.\d{1,3})$/);
      }
    }
  });
});

describe("bucket", () => {
  it("puts a value in the smallest bucket that holds it, else the last", () => {
    expect([0, 1, 3, 60, 61].map((s) => bucket(s, WAIT_BUCKETS))).toEqual([0, 1, 5, 60, 60]);
    expect([0, 7, 400, 999_999].map((s) => bucket(s, LATENCY_BUCKETS))).toEqual([1, 10, 600, 86400]);
  });
});

describe("isSynthetic", () => {
  it("is true only for the configured canary owner", () => {
    expect(isSynthetic({ CANARY_OWNER_ID: "own_canary" } as Env, "own_canary")).toBe(true);
    expect(isSynthetic({ CANARY_OWNER_ID: "own_canary" } as Env, "own_other")).toBe(false);
    expect(isSynthetic({} as Env, undefined)).toBe(false);
    expect(isSynthetic({ CANARY_OWNER_ID: "" } as Env, "")).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/metrics.test.ts`
Expected: FAIL, "Failed to load url ../src/metrics" (the module does not exist).

- [ ] **Step 3: Add the version constant**

Create `src/version.ts`:

```ts
// src/version.ts
export const VERSION = "2.0.0";
// Versions the hosted telemetry route records by name; anything else is recorded as "other".
// Add each release here.
export const KNOWN_VERSIONS = ["2.0.0"] as const;
```

- [ ] **Step 4: Write the metrics module**

Create `src/metrics.ts`:

```ts
// src/metrics.ts
// Product counters in Workers Analytics Engine. The METRICS binding is optional: without it (tests, most
// self-hosters) nothing is written. Every dimension and value comes from the closed lists below, checked by
// TypeScript and again at runtime, so no address, domain, subject, id, code or other email content can
// ever be recorded. track() is synchronous (writeDataPoint does not block) and never throws.
// Data layout: index1 and blob1 are the event, blob2... its dimensions in the order below, double1 is 1,
// double2... its VALUES in order. scripts/metrics-summary.mjs depends on this order: append, never reorder.
import type { Env } from "./env";
import { KNOWN_VERSIONS } from "./version";

const BOOL = [true, false] as const;
// Upper bounds in seconds. A value goes in the smallest bucket that holds it, else the last.
export const WAIT_BUCKETS = [0, 1, 2, 5, 10, 20, 30, 45, 60] as const;
export const LATENCY_BUCKETS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1800, 3600, 86400] as const;
// "At most this many", for self-hosted telemetry.
export const COUNT_BUCKETS = [0, 1, 10, 100, 1000, 10000, 100000] as const;
// Client channels (src/client.ts). "other": a header we don't recognise; "none": no header.
export const CLIENTS = ["clawhub-skill", "mcp", "cli", "sdk", "other", "none"] as const;

export const EVENTS = {
  owner_signup: { intended_use: ["codes", "reading", "sending", "unset"], client: CLIENTS },
  owner_code_email: { purpose: ["signup", "recover"], result: ["sent", "failed", "misconfigured"] },
  inbox_created: { anchored: BOOL, keep: BOOL, synthetic: BOOL, client: CLIENTS },
  first_inbox: { client: CLIENTS },
  email_received: {
    outcome: ["stored", "deferred", "store_failed", "rejected_unknown_address", "rejected_too_large", "rejected_inbox_full"],
    verified: BOOL,
    unparsed: BOOL,
    flagged: BOOL,
    synthetic: BOOL,
  },
  forgery_caught: { reason: ["spoofed_anchor", "other_site_code", "unverified_code"] },
  wait_for_code: {
    outcome: ["code", "link", "ignored_other_domain", "ignored_unverified", "no_code_found", "timeout", "unreadable"],
    waited_s: WAIT_BUCKETS,
    latency_s: [...LATENCY_BUCKETS, "na"],
    synthetic: BOOL,
  },
  first_code: { client: CLIENTS },
  retention_run: { had_failures: BOOL },
  telemetry_report: {
    version: [...KNOWN_VERSIONS, "other"],
    inboxes: COUNT_BUCKETS,
    sandbox_tokens: COUNT_BUCKETS,
    reader_tokens: COUNT_BUCKETS,
    full_tokens: COUNT_BUCKETS,
  },
} as const;

// A count: a non-negative integer, at most MAX_COUNT.
const COUNT = "count" as const;
const MAX_COUNT = 1_000_000;

// Numeric values, written as double2, double3, ...: bucket bounds or counts only.
export const VALUES = {
  wait_for_code: { waited_s: WAIT_BUCKETS, latency_s: [...LATENCY_BUCKETS, -1] },
  retention_run: { inboxes_purged: COUNT, inboxes_failed: COUNT, codes_deleted: COUNT, rate_events_deleted: COUNT, audit_deleted: COUNT },
} as const;

export type EventName = keyof typeof EVENTS;
export type Dims<E extends EventName> = {
  -readonly [K in keyof (typeof EVENTS)[E]]: (typeof EVENTS)[E][K] extends readonly (infer V)[] ? V : never;
};
type ValueSpecs<E extends EventName> = E extends keyof typeof VALUES ? (typeof VALUES)[E] : never;
export type Values<E extends EventName> = {
  -readonly [K in keyof ValueSpecs<E>]: ValueSpecs<E>[K] extends readonly (infer V)[] ? V : number;
};

const SPECS = EVENTS as unknown as Record<string, Record<string, readonly unknown[]>>;
const VALUE_SPECS = VALUES as unknown as Record<string, Record<string, typeof COUNT | readonly number[]>>;

const valueAllowed = (spec: typeof COUNT | readonly number[], v: unknown): boolean =>
  spec === COUNT ? Number.isInteger(v) && (v as number) >= 0 && (v as number) <= MAX_COUNT : spec.includes(v as number);

// The data point for an event, or null if anything in it is outside the vocabulary.
export function toDataPoint(event: string, dims: Record<string, unknown>, values: Record<string, unknown> = {}): AnalyticsEngineDataPoint | null {
  const spec = Object.hasOwn(SPECS, event) ? SPECS[event]! : null;
  if (!spec) return null;
  const keys = Object.keys(spec);
  if (Object.keys(dims).length !== keys.length) return null;
  const blobs: string[] = [event];
  for (const key of keys) {
    if (!Object.hasOwn(dims, key) || !spec[key]!.includes(dims[key])) return null;
    blobs.push(String(dims[key]));
  }
  const valueSpec = Object.hasOwn(VALUE_SPECS, event) ? VALUE_SPECS[event]! : {};
  const names = Object.keys(valueSpec);
  if (Object.keys(values).length !== names.length) return null;
  const doubles = [1];
  for (const name of names) {
    if (!Object.hasOwn(values, name) || !valueAllowed(valueSpec[name]!, values[name])) return null;
    doubles.push(values[name] as number);
  }
  return { indexes: [event], blobs, doubles };
}

// The one place a point leaves the Worker. Tests replace write() to see what would be recorded.
export const metricsSink = {
  write(env: Env, point: AnalyticsEngineDataPoint): void {
    env.METRICS?.writeDataPoint(point);
  },
};

export function track<E extends EventName>(
  env: Env,
  event: E,
  dims: Dims<E>,
  ...values: [ValueSpecs<E>] extends [never] ? [] : [Values<E>]
): void {
  try {
    const point = toDataPoint(event, dims as Record<string, unknown>, (values as unknown[])[0] as Record<string, unknown> | undefined);
    if (!point) {
      // The event name only if it is one of ours; never the values.
      console.warn("metrics_rejected", JSON.stringify({ event: Object.hasOwn(SPECS, event) ? event : "unknown" }));
      return;
    }
    metricsSink.write(env, point);
  } catch {
    // Counting must never break a request.
  }
}

export function bucket<const B extends readonly number[]>(value: number, bounds: B): B[number] {
  for (const b of bounds) if (value <= b) return b;
  return bounds[bounds.length - 1]! as B[number];
}

// Traffic from the canary's owner, kept apart so it doesn't count as usage.
export const isSynthetic = (env: Env, ownerId: string | null | undefined): boolean =>
  Boolean(env.CANARY_OWNER_ID) && ownerId === env.CANARY_OWNER_ID;
```

Note: `toDataPoint` also rejects `482913_000` (above `MAX_COUNT`), so a code can't be smuggled in as a "count".

- [ ] **Step 5: Add the optional bindings to `src/env.ts`**

Add these members to `interface Env`, after `RETENTION_MAX_INBOXES`. All of them are optional, so self-hosters and tests need none:

```ts
  // Workers Analytics Engine dataset for product counters (src/metrics.ts). Optional.
  METRICS?: AnalyticsEngineDataset;
  // Owner id of the canary account; its traffic is marked synthetic in metrics. Not a secret. Optional.
  CANARY_OWNER_ID?: string;
  // Error reports (src/sentry.ts). Off unless SENTRY_DSN is set.
  SENTRY_DSN?: string;
  SENTRY_ENVIRONMENT?: string;
  // Opt-in weekly telemetry from a self-hosted deployment (src/telemetry.ts): "on" to enable.
  TELEMETRY?: string;
  TELEMETRY_URL?: string;
  // Hosted only: salt for hashing a telemetry sender's IP for rate limiting (src/api/telemetry.ts).
  TELEMETRY_IP_SALT?: string;
```

- [ ] **Step 6: Add the dataset bindings to `wrangler.jsonc`**

Environments don't inherit bindings, so add one at the top level and one inside `env.staging`.

At the top level, after `"r2_buckets"`:

```jsonc
  // Product counters (src/metrics.ts). Optional: remove it and nothing is recorded.
  "analytics_engine_datasets": [{ "binding": "METRICS", "dataset": "shellmail_v2_events" }],
```

Inside `env.staging`, after its `"r2_buckets"`:

```jsonc
      "analytics_engine_datasets": [{ "binding": "METRICS", "dataset": "shellmail_v2_staging_events" }],
```

- [ ] **Step 7: Run tests and typecheck**

Run: `npx vitest run test/metrics.test.ts && npm run typecheck`
Expected: PASS (9 tests), and typecheck exits 0. If typecheck reports "Unused '@ts-expect-error' directive", the types are too loose: fix `Dims`, `Values` or `track`, not the test.

- [ ] **Step 8: Run the whole suite**

Run: `npm test`
Expected: PASS, 0 failed. The new binding must not disturb the existing tests.

- [ ] **Step 9: Commit**

```bash
git add src/version.ts src/metrics.ts src/env.ts wrangler.jsonc test/metrics.test.ts
git commit -m "feat: content-free product counters in Workers Analytics Engine

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Client channel header

Clients (the ClawHub skill, the MCP server, the CLI and the SDK, all phase 4) send `ShellMail-Client: <channel>/<version>`, for example `ShellMail-Client: mcp/2.0.1`. The API keeps only the channel, and only if it is on the list. The version and anything else are dropped. This task adds the parser and the test helpers; Tasks 3, 4 and 6 record it.

**Files:**
- Create: `src/client.ts`, `test/client.test.ts`, `test/metrics-helpers.ts`

- [ ] **Step 1: Write the failing test**

Create `test/client.test.ts`:

```ts
import { expect, it } from "vitest";
import { clientOf } from "../src/client";

it.each([
  ["mcp/2.0.1", "mcp"],
  ["clawhub-skill/1.0.0", "clawhub-skill"],
  ["cli/2.0.0-beta.1", "cli"],
  [" sdk/0.1.0 ", "sdk"],
  ["canary/1", "other"],
  ["MCP/1", "other"],
  ["mcp", "other"],
  ["mcp/", "other"],
  ["owner@example.com/1", "other"],
  ["mcp/1.0; drop table", "other"],
  [`mcp/${"1".repeat(40)}`, "other"],
  ["", "none"],
  [undefined, "none"],
] as const)("%s -> %s", (header, expected) => {
  expect(clientOf(header)).toBe(expected);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/client.test.ts`
Expected: FAIL, "Failed to load url ../src/client".

- [ ] **Step 3: Write `src/client.ts`**

```ts
// src/client.ts
// Which client channel a request came through, from the ShellMail-Client header ("<channel>/<version>").
// Only a known channel is kept; the version and any other text are dropped, so nothing free-form is recorded.
import { CLIENTS } from "./metrics";

export type Client = (typeof CLIENTS)[number];
export const CLIENT_HEADER = "ShellMail-Client";

const KNOWN: readonly string[] = CLIENTS.filter((c) => c !== "other" && c !== "none");
const FORMAT = /^([a-z][a-z-]{0,30})\/[0-9A-Za-z.+-]{1,32}$/;

export function clientOf(header: string | undefined): Client {
  const value = header?.trim() ?? "";
  if (!value) return "none";
  const channel = FORMAT.exec(value)?.[1];
  return channel !== undefined && KNOWN.includes(channel) ? (channel as Client) : "other";
}
```

- [ ] **Step 4: Add the test helpers**

Create `test/metrics-helpers.ts`:

```ts
// test/metrics-helpers.ts
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { metricsSink } from "../src/metrics";

export interface Captured {
  event: string;
  dims: string[];
  doubles: number[];
}

// Records every data point instead of writing it. Undo with vi.restoreAllMocks() in afterEach.
export function captureMetrics() {
  const points: Captured[] = [];
  vi.spyOn(metricsSink, "write").mockImplementation((_env, p) => {
    const [event, ...dims] = (p.blobs ?? []).map(String);
    points.push({ event: event!, dims, doubles: p.doubles ?? [] });
  });
  return { points, of: (event: string) => points.filter((p) => p.event === event).map((p) => p.dims) };
}

// Like call() in helpers.ts, with extra request headers and an optional env override.
export async function callWith(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; env?: Env } = {},
) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://shellmail.test${path}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }),
    opts.env ?? env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
```

- [ ] **Step 5: Run tests**

Run: `npx vitest run test/client.test.ts && npm run typecheck`
Expected: PASS (13 tests), and typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add src/client.ts test/client.test.ts test/metrics-helpers.ts
git commit -m "feat: ShellMail-Client header reduced to a closed channel list

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: Count signups and owner-code emails

**Files:**
- Create: `test/metrics-owners.test.ts`
- Modify: `src/api/owners.ts` (functions `issueCode`, `verifyOwner`)

- [ ] **Step 1: Write the failing test**

Create `test/metrics-owners.test.ts`:

```ts
import { afterEach, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

async function codeFor(email: string): Promise<string> {
  memoryOutbox.length = 0;
  await call("POST", "/v2/owners", { body: { email } });
  return /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1]!;
}

it("counts a signup by intended use and client, and a recovery as no signup", async () => {
  const m = captureMetrics();
  const code = await codeFor("new@example.com");
  const r = await callWith("POST", "/v2/owners/verify", {
    body: { email: "new@example.com", code, intended_use: "reading" },
    headers: { "ShellMail-Client": "cli/2.0.0" },
  });
  expect(r.status).toBe(200);
  await signup("new@example.com"); // the owner exists now: this is a recovery
  expect(m.of("owner_signup")).toEqual([["reading", "cli"]]);
  expect(m.of("owner_code_email")).toEqual([["signup", "sent"], ["recover", "sent"]]);
});

it("records unset when intended_use is missing or not one of the options", async () => {
  const m = captureMetrics();
  await signup("a@example.com");
  const code = await codeFor("b@example.com");
  await call("POST", "/v2/owners/verify", { body: { email: "b@example.com", code, intended_use: "owner@example.com" } });
  expect(m.of("owner_signup")).toEqual([["unset", "none"], ["unset", "none"]]);
});

it("counts a code email that could not be sent", async () => {
  const m = captureMetrics();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(memoryOutbox, "push").mockImplementation(() => {
    throw new Error("mail down");
  });
  const r = await call("POST", "/v2/owners", { body: { email: "x@example.com" } });
  expect(r.status).toBe(500);
  expect(m.of("owner_code_email")).toEqual([["signup", "failed"]]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/metrics-owners.test.ts`
Expected: FAIL: `expected [] to deeply equal [ [ 'reading', 'cli' ] ]` (nothing is tracked yet).

- [ ] **Step 3: Hook `issueCode`**

In `src/api/owners.ts`, replace `import { getMailer } from "../mailer";` with:

```ts
import { CLIENT_HEADER, clientOf } from "../client";
import { getMailer, type Mailer } from "../mailer";
import { track } from "../metrics";
```

In function `issueCode`, replace the line `const mailer = getMailer(c.env);` with:

```ts
  let mailer: Mailer;
  try {
    mailer = getMailer(c.env);
  } catch (error) {
    track(c.env, "owner_code_email", { purpose, result: "misconfigured" });
    throw error;
  }
```

Wrap the `await mailer.send({ ... });` statement. Keep its argument exactly as it is in the file:

```ts
  try {
    await mailer.send({ /* unchanged */ });
  } catch (error) {
    track(c.env, "owner_code_email", { purpose, result: "failed" });
    throw error;
  }
  track(c.env, "owner_code_email", { purpose, result: "sent" });
```

- [ ] **Step 4: Hook `verifyOwner`**

In function `verifyOwner`, in the new-owner branch, add the following directly after `await audit(c.env.DB, { ownerId, action: "owner.signup", result: "ok" });`:

```ts
  // Aggregate counts only (spec section 4); the answer itself stays on the owner's record.
  track(c.env, "owner_signup", { intended_use: intended ?? "unset", client: clientOf(c.req.header(CLIENT_HEADER)) });
```

Recoveries (the `if (existing)` branch) are not signups, so they are not counted.

- [ ] **Step 5: Run tests**

Run: `npx vitest run test/metrics-owners.test.ts test/owners.test.ts test/owners-security.test.ts && npm run typecheck`
Expected: PASS, and typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add src/api/owners.ts test/metrics-owners.test.ts
git commit -m "feat: count signups by intended use and client, and owner-code email results

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Count inboxes created, and each owner's first inbox

**Files:**
- Create: `test/metrics-inboxes.test.ts`
- Modify: `src/api/inboxes.ts` (function `createInbox`)

- [ ] **Step 1: Write the failing test**

Create `test/metrics-inboxes.test.ts`:

```ts
import { afterEach, expect, it, vi } from "vitest";
import { signup } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

it("counts created inboxes by anchoring, keep and client, and not refused ones", async () => {
  const { agent_token: token } = await signup();
  const m = captureMetrics();
  await callWith("POST", "/v2/inboxes", { token, body: {} });
  await callWith("POST", "/v2/inboxes", { token, body: { for: "acme.com" }, headers: { "ShellMail-Client": "mcp/1.2.3" } });
  await callWith("POST", "/v2/inboxes", { token, body: { keep: true }, headers: { "ShellMail-Client": "Evil Agent/1" } });
  await callWith("POST", "/v2/inboxes", { token, body: { ttl: "nonsense" } });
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
  const first = (await callWith("POST", "/v2/inboxes", { token, body: {} })).json;
  await callWith("DELETE", `/v2/inboxes/${first.inbox_id}`, { token });
  const m = captureMetrics();
  await callWith("POST", "/v2/inboxes", { token, body: {} });
  expect(m.of("first_inbox")).toEqual([]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/metrics-inboxes.test.ts`
Expected: FAIL: `expected [] to deeply equal [...]`.

- [ ] **Step 3: Hook `createInbox`**

In `src/api/inboxes.ts` add:

```ts
import { CLIENT_HEADER, clientOf } from "../client";
import { isSynthetic, track } from "../metrics";
```

In function `createInbox`, add the following directly after the `const row = await insertInbox(...)` statement:

```ts
  const client = clientOf(c.req.header(CLIENT_HEADER));
  track(c.env, "inbox_created", { anchored: forDomain !== null, keep, synthetic: isSynthetic(c.env, p.ownerId), client });
  // The owner's first inbox ever (deleted inboxes keep their row). Checked after the response.
  c.executionCtx.waitUntil(
    c.env.DB.prepare("SELECT EXISTS (SELECT 1 FROM inboxes WHERE owner_id = ? AND id != ?) AS seen")
      .bind(p.ownerId, row.id)
      .first<{ seen: number }>()
      .then((r) => { if (r && !r.seen) track(c.env, "first_inbox", { client }); }, () => undefined),
  );
```

Two first inboxes created at the same moment can both see each other, and then neither is counted. That's acceptable: the funnel is directional.

- [ ] **Step 4: Run tests**

Run: `npx vitest run test/metrics-inboxes.test.ts test/inboxes.test.ts && npm run typecheck`
Expected: PASS, and typecheck exits 0. If an existing test counts D1 statements around `POST /v2/inboxes`, raise its expected count by 1 and add the comment `// + the first_inbox check (metrics, after the response)`.

- [ ] **Step 5: Commit**

```bash
git add src/api/inboxes.ts test/metrics-inboxes.test.ts
git commit -m "feat: count inboxes created and each owner's first inbox, by client

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Count received mail and forgeries caught

A forgery is counted when mail is stored, using the summary the handler already has. There are three kinds:
- `spoofed_anchor`: the inbox is anchored, the From site is the anchor's site, and the sender is not verified. This also counts real senders that pass only SPF: DMARC is never trusted with Cloudflare's header shape (see `docs/follow-ups.md`), so they show as unverified.
- `other_site_code`: the inbox is anchored, the From site is another site, and the message carries a code or link. Lookalikes land here.
- `unverified_code`: the inbox has no anchor, the sender is not verified, and the message carries a code or link.

**Files:**
- Create: `src/inbound/forgery.ts`, `test/forgery.test.ts`, `test/metrics-inbound.test.ts`
- Modify: `src/inbound/handler.ts` (function `handleEmail`)

- [ ] **Step 1: Write the failing unit test**

Create `test/forgery.test.ts`:

```ts
import { expect, it } from "vitest";
import { forgeryReason } from "../src/inbound/forgery";

const msg = (o: { verified: boolean; senderDomain: string | null; codes?: string[]; kept?: number; ignored?: number }) => ({
  verified: o.verified,
  senderDomain: o.senderDomain,
  codes: o.codes ?? [],
  links: { kept: Array(o.kept ?? 0).fill({}), ignored: Array(o.ignored ?? 0).fill({}) },
});

it.each([
  ["an unverified sender on the anchor's site", msg({ verified: false, senderDomain: "mail.acme.com" }), "acme.com", "spoofed_anchor"],
  ["a verified sender on another site, with a code", msg({ verified: true, senderDomain: "acme-c0m.com", codes: ["111111"] }), "acme.com", "other_site_code"],
  ["a verified sender on another site, with a link", msg({ verified: true, senderDomain: "acme-c0m.com", ignored: 1 }), "acme.com", "other_site_code"],
  ["an unverified sender with a code, no anchor", msg({ verified: false, senderDomain: "other.com", codes: ["111111"] }), null, "unverified_code"],
  ["the real sender", msg({ verified: true, senderDomain: "acme.com", codes: ["111111"] }), "acme.com", null],
  ["another site with nothing to act on", msg({ verified: true, senderDomain: "news.example", kept: 0 }), "acme.com", null],
  ["unparsed mail", msg({ verified: false, senderDomain: null }), "acme.com", null],
  ["a verified sender, no anchor", msg({ verified: true, senderDomain: "acme.com", codes: ["111111"] }), null, null],
] as const)("%s", (_name, summary, forDomain, expected) => {
  expect(forgeryReason(summary, forDomain)).toBe(expected);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/forgery.test.ts`
Expected: FAIL, "Failed to load url ../src/inbound/forgery".

- [ ] **Step 3: Write `src/inbound/forgery.ts`**

```ts
// src/inbound/forgery.ts
// Which kind of forgery a stored message is, for counting only (src/metrics.ts). Nothing here changes
// what an agent sees: that is decided in wait_for_code and list_emails.
// A heuristic: spoofed_anchor also counts real senders that pass only SPF (shown as unverified), and
// other_site_code counts any mail from another site carrying a code or link. Good for spotting spikes.
import { baseDomain } from "../lib/domains";

export type ForgeryReason = "spoofed_anchor" | "other_site_code" | "unverified_code";

interface Stored {
  verified: boolean;
  senderDomain: string | null;
  codes: readonly string[];
  links: { kept: readonly unknown[]; ignored: readonly unknown[] };
}

export function forgeryReason(s: Stored, forDomain: string | null): ForgeryReason | null {
  const site = s.senderDomain === null ? null : baseDomain(s.senderDomain);
  const anchor = forDomain === null ? null : baseDomain(forDomain);
  if (site === null) return null; // unparsed or no From domain: nothing to attribute
  if (anchor !== null && site === anchor) return s.verified ? null : "spoofed_anchor";
  const actionable = s.codes.length > 0 || s.links.kept.length > 0 || s.links.ignored.length > 0;
  if (!actionable) return null;
  if (anchor !== null) return "other_site_code";
  return s.verified ? null : "unverified_code";
}
```

- [ ] **Step 4: Run unit test**

Run: `npx vitest run test/forgery.test.ts`
Expected: PASS (8 tests).

- [ ] **Step 5: Write the failing integration test**

Create `test/metrics-inbound.test.ts`. Each inbox gets its own owner email: calling `signup()` twice with the same email is a recovery, which returns no agent token.

```ts
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { call, deliver, deliverRaw, pass, rawEmail, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

const newInbox = async (email: string, body: object = { for: "acme.com" }) => {
  const { agent_token } = await signup(email);
  return (await call("POST", "/v2/inboxes", { token: agent_token, body })).json as { inbox_id: string; address: string };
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
```

- [ ] **Step 6: Run test to verify it fails**

Run: `npx vitest run test/metrics-inbound.test.ts`
Expected: FAIL: `expected [] to deeply equal [...]`.

- [ ] **Step 7: Hook `handleEmail`**

In `src/inbound/handler.ts` add:

```ts
import { isSynthetic, track } from "../metrics";
import { forgeryReason } from "./forgery";
```

In function `handleEmail`, make three changes:

(a) In the `reject` closure, add this before `message.setReject(REJECT_MESSAGE);`:

```ts
    track(env, "email_received", { outcome: `rejected_${reason}` as const, verified: false, unparsed: false, flagged: false, synthetic: false });
```

(b) Inside the `try` block, add this directly after the `await audit(env.DB, { ... action: "email.received", ... });` statement:

```ts
    const flags = summary.flags;
    track(env, "email_received", {
      outcome: "stored",
      verified: summary.verified,
      unparsed: flags.includes("unparsed") || flags.includes("html_unparsed"),
      flagged: flags.includes("suspicious_content") || flags.includes("hidden_text_removed"),
      synthetic: isSynthetic(env, inbox.owner_id),
    });
    const forgery = forgeryReason(summary, inbox.for_domain);
    if (forgery) track(env, "forgery_caught", { reason: forgery });
```

(c) Make this the first statement of the `catch (error)` block:

```ts
    track(env, "email_received", { outcome: error instanceof InboxBusy ? "deferred" : "store_failed", verified: false, unparsed: false, flagged: false, synthetic: false });
```

`track` never throws, so none of these can change what the sender is told.

- [ ] **Step 8: Run tests**

Run: `npx vitest run test/metrics-inbound.test.ts test/inbound.test.ts test/signature-handler.test.ts test/forgery.test.ts && npm run typecheck`
Expected: PASS, and typecheck exits 0.

- [ ] **Step 9: Commit**

```bash
git add src/inbound/forgery.ts src/inbound/handler.ts test/forgery.test.ts test/metrics-inbound.test.ts
git commit -m "feat: count received mail outcomes and forgeries caught

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Count wait_for_code outcomes, and each owner's first code

A wrapper around `waitForCode` records the outcome, so this task doesn't touch its loop (which other branches are editing). The outcomes are:
- `code` and `link` (200)
- `ignored_other_domain` and `ignored_unverified` (409)
- `no_code_found` (422)
- `timeout` (504)
- `unreadable`: a 504 while the inbox holds mail that couldn't be parsed. `wait_for_code` skips such mail, so the code may be in it.

Other errors (401, 404, 410) are not recorded. `latency_s` runs from ShellMail's receipt of the mail to the response that returned it; the canary measures send to fetch. On a 200, `first_code` is recorded if the owner has no earlier successful `GET /v2/inboxes/:id/code` in the audit log. The audit log keeps 90 days by default, so "first" means first within that window.

**Files:**
- Create: `src/api/code-metrics.ts`, `test/metrics-code.test.ts`
- Modify: `src/api/router.ts` (the `GET /v2/inboxes/:id/code` registration), `test/wait-for-code.test.ts` (statement count)

- [ ] **Step 1: Write the failing test**

Create `test/metrics-code.test.ts`:

```ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { call, deliver, deliverRaw, pass, signup, unparsable } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

async function setup(body: object = { for: "acme.com" }) {
  const { agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body })).json as { inbox_id: string; address: string };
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
    ["timeout", 504, async (_to: string) => {}],
    ["unreadable", 504, (to: string) => deliverRaw(to, unparsable(to))],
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/metrics-code.test.ts`
Expected: FAIL: `expected [] to deeply equal [ { dims: [ 'code', '0', '10', 'false' ], ... } ]`.

- [ ] **Step 3: Write the wrapper**

Create `src/api/code-metrics.ts`:

```ts
// src/api/code-metrics.ts
// Records how each wait_for_code call ended (src/metrics.ts). Reads only the status, the error code and,
// for a 200, whether a code was returned and when the mail arrived. Every lookup runs after the response
// (waitUntil), so none delays or changes it.
import type { Context, Handler } from "hono";
import type { AppEnv } from "./app";
import { CLIENT_HEADER, clientOf } from "../client";
import { ApiError } from "../lib/errors";
import { clock } from "../lib/http";
import { LATENCY_BUCKETS, WAIT_BUCKETS, bucket, isSynthetic, track, type Dims } from "../metrics";

type Outcome = Dims<"wait_for_code">["outcome"];

const ERROR_OUTCOMES: Partial<Record<string, Outcome>> = {
  ignored_other_domain: "ignored_other_domain",
  ignored_unverified: "ignored_unverified",
  no_code_found: "no_code_found",
  timeout: "timeout",
};

// Mail wait_for_code skips because it could not be read ('unparsed' also matches html_unparsed).
const HAS_UNREADABLE = "SELECT 1 FROM messages WHERE inbox_id = ? AND instr(flags_json, 'unparsed') > 0 LIMIT 1";
// An earlier successful wait_for_code by this owner, from the guard's audit rows (kept 90 days by default).
const HAD_CODE = "SELECT EXISTS (SELECT 1 FROM audit_log WHERE owner_id = ? AND action = 'GET /v2/inboxes/:id/code' AND result = 'ok' AND ts < ?) AS seen";

export function withCodeMetrics(handler: (c: Context<AppEnv>) => Promise<Response>): Handler<AppEnv> {
  return async (c) => {
    const started = clock.now();
    const startedIso = new Date().toISOString();
    const p = c.get("principal");
    const ownerId = p.kind === "agent" ? p.ownerId : null;
    const synthetic = isSynthetic(c.env, ownerId);
    const record = (outcome: Outcome, waitedMs: number, latencyMs: number | null) => {
      const waited = bucket(Math.floor(waitedMs / 1000), WAIT_BUCKETS);
      const latency = latencyMs === null ? null : bucket(Math.floor(Math.max(0, latencyMs) / 1000), LATENCY_BUCKETS);
      track(c.env, "wait_for_code", { outcome, waited_s: waited, latency_s: latency ?? "na", synthetic }, { waited_s: waited, latency_s: latency ?? -1 });
    };

    let res: Response;
    try {
      res = await handler(c);
    } catch (error) {
      const waited = clock.now() - started;
      const outcome = error instanceof ApiError ? ERROR_OUTCOMES[error.code] : undefined;
      if (outcome === "timeout") {
        c.executionCtx.waitUntil(
          c.env.DB.prepare(HAS_UNREADABLE).bind(c.req.param("id") ?? "").first().then(
            (row) => record(row ? "unreadable" : "timeout", waited, null),
            () => record("timeout", waited, null),
          ),
        );
      } else if (outcome) {
        record(outcome, waited, null);
      }
      throw error;
    }
    if (res.status === 200) {
      const waited = clock.now() - started;
      const fetchedAt = Date.now();
      const client = clientOf(c.req.header(CLIENT_HEADER));
      c.executionCtx.waitUntil(
        (async () => {
          const body = await res.clone().json<{ code: string | null; received_at: string }>();
          record(body.code ? "code" : "link", waited, fetchedAt - Date.parse(body.received_at));
          if (ownerId === null) return;
          const prior = await c.env.DB.prepare(HAD_CODE).bind(ownerId, startedIso).first<{ seen: number }>();
          if (prior && !prior.seen) track(c.env, "first_code", { client });
        })().catch(() => undefined),
      );
    }
    return res;
  };
}
```

- [ ] **Step 4: Use it in the router**

In `src/api/router.ts`, add `import { withCodeMetrics } from "./code-metrics";` and change the registration of `"GET /v2/inboxes/:id/code"` to:

```ts
register(app, "GET /v2/inboxes/:id/code", withCodeMetrics(waitForCode));
```

- [ ] **Step 5: Update the statement count**

A timeout now runs one more statement (the unreadable check), after the response. In `test/wait-for-code.test.ts`, in the test "stays within the Workers Free D1 limit over a 60s wait, backing off", replace:

```ts
    // Token lookup, last_used_at, inbox, 31 polls of one statement each, audit.
    expect(prepare).toHaveBeenCalledTimes(35);
```

with:

```ts
    // Token lookup, last_used_at, inbox, 31 polls of one statement each, audit, and the metrics check for
    // unreadable mail after a timeout (src/api/code-metrics.ts). Still well under Workers Free's 50.
    expect(prepare).toHaveBeenCalledTimes(36);
```

- [ ] **Step 6: Run tests**

Run: `npx vitest run test/metrics-code.test.ts test/wait-for-code.test.ts test/app.test.ts && npm run typecheck`
Expected: PASS, and typecheck exits 0.

- [ ] **Step 7: Commit**

```bash
git add src/api/code-metrics.ts src/api/router.ts test/metrics-code.test.ts test/wait-for-code.test.ts
git commit -m "feat: count wait_for_code outcomes and each owner's first code

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Count retention runs

**Files:**
- Create: `test/metrics-retention.test.ts`
- Modify: `src/retention.ts` (function `runRetention`)

- [ ] **Step 1: Write the failing test**

Create `test/metrics-retention.test.ts`:

```ts
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { runRetention } from "../src/retention";
import { call, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

it("records each retention run with its counts", async () => {
  const { agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token })).json;
  await env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(inbox.inbox_id).run();
  vi.spyOn(console, "log").mockImplementation(() => {});
  const m = captureMetrics();
  const s = await runRetention(env);
  expect(s.inboxes_purged).toBe(1);
  expect(m.points).toEqual([
    { event: "retention_run", dims: ["false"], doubles: [1, s.inboxes_purged, s.inboxes_failed, s.codes_deleted, s.rate_events_deleted, s.audit_deleted] },
  ]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/metrics-retention.test.ts`
Expected: FAIL: `expected [] to deeply equal [ { event: 'retention_run', ... } ]`.

- [ ] **Step 3: Hook `runRetention`**

In `src/retention.ts`, add `import { track } from "./metrics";`. In function `runRetention`, add this directly after `console.log("retention_run", JSON.stringify(summary));`:

```ts
  track(env, "retention_run", { had_failures: summary.inboxes_failed > 0 }, summary);
```

`RetentionSummary` has exactly the five value names in `VALUES.retention_run`. If a field is added to it later, add the name to the end of `VALUES.retention_run` too, or typecheck fails here. A run that touches more than 1,000,000 rows is dropped as out of range, which is harmless.

- [ ] **Step 4: Run tests**

Run: `npx vitest run test/metrics-retention.test.ts test/retention.test.ts && npm run typecheck`
Expected: PASS, and typecheck exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/retention.ts test/metrics-retention.test.ts
git commit -m "feat: count retention runs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: Vocabulary sweep across a whole session

This is the regression gate for the rule "never addresses, domains, subjects, ids, codes or email content". It drives every hook with attacker-shaped mail and a client header, then checks every recorded point. Task 16 extends it to telemetry.

**Files:**
- Create: `test/metrics-sweep.test.ts`

- [ ] **Step 1: Write the test**

```ts
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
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
  const kept = (await callWith("POST", "/v2/inboxes", { token, body: { keep: true } })).json;

  await deliver({ from: "x_evil@acme-cloud-io.com", fromName: "X_EVIL_NAME", to: anchored.address, subject: "X_EVIL_SUBJECT", text: "Your code is 987654", auth: pass("acme-cloud-io.com") });
  await deliver({ from: "spoof@acme-cloud.io", to: anchored.address, subject: "X_EVIL_SUBJECT", text: "Your code is 987654" });
  await deliverRaw(kept.address, unparsable(kept.address));
  await deliver({ from: "a@x-evil-other.com", to: "nobody@shellmail.test", subject: "X_EVIL_SUBJECT", text: "hi" });
  await callWith("GET", `/v2/inboxes/${anchored.inbox_id}/code?wait=0`, { token, headers: client });
  await deliver({ from: "no-reply@acme-cloud.io", to: anchored.address, subject: "Verify", text: "Your code is 482913", auth: pass("acme-cloud.io") });
  await callWith("GET", `/v2/inboxes/${anchored.inbox_id}/code?wait=0`, { token, headers: client });
  await callWith("GET", `/v2/inboxes/${kept.inbox_id}/code?wait=0`, { token });
  await runRetention(env);

  // Not vacuous: every hook fired.
  expect(new Set(m.points.map((p) => p.event))).toEqual(
    new Set(["owner_code_email", "owner_signup", "inbox_created", "first_inbox", "email_received", "forgery_caught", "wait_for_code", "first_code", "retention_run"]),
  );
  for (const p of m.points) {
    const allowed = Object.values(EVENTS[p.event as keyof typeof EVENTS]).map((values) => (values as readonly unknown[]).map(String));
    expect(p.dims, p.event).toHaveLength(allowed.length);
    p.dims.forEach((v, i) => expect(allowed[i], `${p.event} dimension ${i}`).toContain(v));
  }
  const recorded = JSON.stringify(m.points);
  expect(recorded).not.toMatch(ID);
  for (const s of ["@", "acme", "evil", "example", "shellmail", "987654", "482913", "9.8.7", anchored.address, kept.address]) {
    expect(recorded).not.toContain(s);
  }
});
```

- [ ] **Step 2: Run it**

Run: `npx vitest run test/metrics-sweep.test.ts`
Expected: PASS. Tasks 3 to 7 already implement every hook. If it fails, a hook is writing something outside the vocabulary: fix the hook.

- [ ] **Step 3: Run the whole suite and typecheck**

Run: `npm test && npm run typecheck`
Expected: PASS, 0 failed, and typecheck exits 0.

- [ ] **Step 4: Commit**

```bash
git add test/metrics-sweep.test.ts
git commit -m "test: every recorded metric uses the closed vocabulary and carries nothing from mail

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Canary check logic

The canary is a separate Worker that uses only the public API, the way an agent would. It sends from its **own Resend account** on the subdomain `canary.shellmail.ai` (`canary@canary.shellmail.ai`). That way it never uses up the daily quota that signup emails depend on. Its sender domain still has `shellmail.ai` as its site, so `from_domain=shellmail.ai` anchors it.

It has two modes:
- **fresh** (production, once v2 owns Email Routing for `shellmail.ai`): create an inbox, send a random code to it, call `wait_for_code?wait=60&from_domain=shellmail.ai` once, compare, then delete the inbox.
- **fixed** (staging): Email Routing there can route only exact addresses, because the zone catch-all belongs to v1. So the canary uses one pre-created `keep` inbox (`FIXED_INBOX_ID`) whose address has an exact routing rule. It reads the cursor (`latest_email_id`), sends, and waits with `list_emails?after=<cursor>` until the email with this run's code arrives. Then it calls `wait_for_code?wait=0` and checks that it returns that code (the newest trusted code). It never deletes the inbox.

On a failure it waits 60 seconds and tries once more, so it reports a failure only after two failed attempts in a row. It then pings `HEARTBEAT_URL` on success, or `HEARTBEAT_URL/fail` on failure, which opens a Better Stack incident at once. A run that never pings (a crash, or a cron that stopped) pages after the heartbeat's grace period. Each attempt calls `wait_for_code` exactly once, so each attempt is one canary row in the readout.

The stage names are:
- `config`: a missing setting.
- `create`, `cursor`, `send`, `wait`, `match`, `delete`: the steps of a check.
- `untrusted`: the canary's own email came back as ignored or withheld (409, 422, or listed as withheld). That means sender verification or anchoring is broken, or Resend's DKIM changed.
- `heartbeat`, `internal`.

It logs one line per run: `canary {"ok":…,"mode":…,"stage":…,"latency_ms":…,"attempts":…}`. It never logs a token, key, address or code.

**Files:**
- Create: `canary/src/canary.ts`, `canary/test/canary.test.ts`
- Modify: `vitest.config.ts`, `tsconfig.json`

- [ ] **Step 1: Collect canary tests and typecheck canary code**

In `vitest.config.ts`, change the `include` in `test` to:

```ts
      include: ["test/**/*.test.ts", "canary/test/**/*.test.ts"],
```

In `tsconfig.json`, change `"include"` to:

```json
  "include": ["src", "test", "canary"]
```

- [ ] **Step 2: Write the failing test**

Create `canary/test/canary.test.ts`:

```ts
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCanary, type CanaryEnv } from "../src/canary";

afterEach(() => vi.restoreAllMocks());

const SECRETS = ["sma_CANARY_SECRET", "re_RESEND_SECRET", "HB_SECRET"];
const base: CanaryEnv = {
  CANARY_MODE: "fresh",
  API_BASE: "https://api.test",
  FROM_ADDRESS: "ShellMail Canary <canary@canary.shellmail.ai>",
  FROM_DOMAIN: "shellmail.ai",
  CANARY_AGENT_TOKEN: "sma_CANARY_SECRET",
  RESEND_API_KEY: "re_RESEND_SECRET",
  HEARTBEAT_URL: "https://heartbeat.test/api/v1/heartbeat/HB_SECRET",
};
const fixed: CanaryEnv = { ...base, CANARY_MODE: "fixed", FIXED_INBOX_ID: "ibx_fixed" };

interface Call { method: string; url: URL; auth: string | null; body: any }
interface Mail { email_id: string; codes?: string[]; withheld?: string }

// A fake ShellMail API, Resend and heartbeat. `deliver` decides what arrives for each code sent:
// a code (a trusted email with that code), "withheld" (an email the API withholds), or null (nothing).
function world({ deliver = (code: string): string | null => code, oldCodes = [] as string[], status = {} as Record<string, number> } = {}) {
  const calls: Call[] = [];
  const emails: Mail[] = oldCodes.map((c, i) => ({ email_id: `em_old${i}`, codes: [c] }));
  const reply = (key: string, code: number, json: unknown) => new Response(JSON.stringify(json), { status: status[key] ?? code });
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, url, auth: headers.get("Authorization"), body });
    if (url.host === "api.resend.com") {
      const got = deliver(/\b(\d{6})\b/.exec(body.text)![1]!);
      const id = `em_new${emails.length}`;
      if (got === "withheld") emails.push({ email_id: id, withheld: "sender_unverified" });
      else if (got) emails.push({ email_id: id, codes: [got] });
      return reply("send", 200, { id: "re_1" });
    }
    if (url.host === "heartbeat.test") return reply("heartbeat", 200, {});
    switch (`${method} ${url.pathname.replace(/ibx_\w+/, ":id")}`) {
      case "POST /v2/inboxes":
        return reply("create", 201, { inbox_id: "ibx_fresh", address: "fresh@v2test.example" });
      case "GET /v2/inboxes":
        return reply("list", 200, { inboxes: [{ inbox_id: "ibx_fixed", address: "fixed@v2test.example" }] });
      case "GET /v2/inboxes/:id/emails": {
        const after = url.searchParams.get("after");
        const from = after === null ? emails.length - 1 : after === "start" ? 0 : emails.findIndex((e) => e.email_id === after) + 1;
        return reply("emails", 200, { emails: emails.slice(Math.max(0, from)), has_more: false, latest_email_id: emails.at(-1)?.email_id ?? after ?? null });
      }
      case "GET /v2/inboxes/:id/code": {
        const last = emails.at(-1);
        if (!last) return reply("code", 504, { error: "timeout" });
        return last.withheld ? reply("code", 409, { error: "ignored_unverified" }) : reply("code", 200, { code: last.codes![0] });
      }
      case "DELETE /v2/inboxes/:id":
        return reply("delete", 200, { deleted: true });
    }
    return new Response("{}", { status: 404 });
  };
  const hits = (host: string, path = "") => calls.filter((c) => c.url.host === host && c.url.pathname.includes(path));
  let t = 0;
  const deps = { fetch: fetch as typeof globalThis.fetch, now: () => (t += 500), code: () => "246810", sleep: async () => {} };
  return { calls, hits, deps };
}

describe("fresh mode", () => {
  it("creates, sends, fetches the code, deletes and pings the heartbeat", async () => {
    const w = world();
    const result = await runCanary(base, w.deps);
    expect(result).toEqual({ ok: true, mode: "fresh", stage: null, latency_ms: expect.any(Number), attempts: 1 });
    expect(w.calls.map((c) => `${c.method} ${c.url.host}${c.url.pathname}`)).toEqual([
      "POST api.test/v2/inboxes",
      "POST api.resend.com/emails",
      "GET api.test/v2/inboxes/ibx_fresh/code",
      "DELETE api.test/v2/inboxes/ibx_fresh",
      "GET heartbeat.test/api/v1/heartbeat/HB_SECRET",
    ]);
    expect(w.hits("api.resend.com")[0]!.body).toMatchObject({ from: "ShellMail Canary <canary@canary.shellmail.ai>", to: ["fresh@v2test.example"] });
    const wait = w.hits("api.test", "/code")[0]!;
    expect([wait.url.searchParams.get("from_domain"), wait.url.searchParams.get("wait")]).toEqual(["shellmail.ai", "60"]);
  });

  it("sends each credential only to its own service", async () => {
    const w = world();
    await runCanary(base, w.deps);
    for (const c of w.calls) {
      if (c.url.host === "api.test") expect(c.auth).toBe("Bearer sma_CANARY_SECRET");
      if (c.url.host === "api.resend.com") expect(c.auth).toBe("Bearer re_RESEND_SECRET");
      if (c.url.host === "heartbeat.test") expect(c.auth).toBeNull();
    }
  });

  it("retries once, then reports a wrong code to heartbeat/fail, deleting both inboxes", async () => {
    const w = world({ deliver: () => "135791" });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "match", attempts: 2 });
    expect(w.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
    expect(w.hits("heartbeat.test").map((c) => c.url.pathname)).toEqual(["/api/v1/heartbeat/HB_SECRET/fail"]);
  });

  it("passes when the retry succeeds", async () => {
    let sent = 0;
    const w = world({ deliver: (code) => (++sent === 1 ? null : code) });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: true, stage: null, attempts: 2 });
    expect(w.hits("heartbeat.test").map((c) => c.url.pathname)).toEqual(["/api/v1/heartbeat/HB_SECRET"]);
  });

  it("fails at wait when the mail never arrives, with one wait_for_code call per attempt", async () => {
    const w = world({ deliver: () => null });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "wait", latency_ms: null });
    expect(w.hits("api.test", "/code")).toHaveLength(2);
  });

  it("fails as untrusted when its own mail is ignored", async () => {
    const w = world({ deliver: () => "withheld" });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "untrusted" });
  });

  it("stops at the first failing step", async () => {
    const w = world({ status: { create: 401 } });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "create" });
    expect(w.hits("api.resend.com")).toEqual([]);
  });

  it("refuses to run without its settings, and says so to the heartbeat", async () => {
    const w = world();
    expect(await runCanary({ ...base, CANARY_AGENT_TOKEN: undefined }, w.deps)).toMatchObject({ ok: false, stage: "config", attempts: 0 });
    expect(w.calls.map((c) => c.url.pathname)).toEqual(["/api/v1/heartbeat/HB_SECRET/fail"]);
    const silent = world();
    await runCanary({ ...base, HEARTBEAT_URL: undefined }, silent.deps);
    expect(silent.calls).toEqual([]);
  });
});

describe("fixed mode", () => {
  it("ignores codes already in the inbox, checks wait_for_code, and keeps the inbox", async () => {
    const w = world({ oldCodes: ["111111", "222222"] });
    expect(await runCanary(fixed, w.deps)).toMatchObject({ ok: true, mode: "fixed", stage: null, attempts: 1 });
    const waits = w.hits("api.test", "/emails").filter((c) => c.url.searchParams.has("after"));
    expect([waits[0]!.url.searchParams.get("after"), waits[0]!.url.searchParams.get("from_domain")]).toEqual(["em_old1", "shellmail.ai"]);
    expect(w.hits("api.test", "/code")).toHaveLength(1);
    expect(w.calls.filter((c) => c.method === "DELETE" || (c.method === "POST" && c.url.host === "api.test"))).toEqual([]);
  });

  it("fails at wait when only some other code arrives", async () => {
    const w = world({ oldCodes: ["111111"], deliver: () => "135791" });
    expect(await runCanary(fixed, w.deps)).toMatchObject({ ok: false, stage: "wait" });
  });

  it("fails as untrusted when its own mail is withheld", async () => {
    const w = world({ oldCodes: ["111111"], deliver: () => "withheld" });
    expect(await runCanary(fixed, w.deps)).toMatchObject({ ok: false, stage: "untrusted" });
  });

  it("needs FIXED_INBOX_ID", async () => {
    const w = world();
    expect(await runCanary({ ...fixed, FIXED_INBOX_ID: undefined }, w.deps)).toMatchObject({ ok: false, stage: "config" });
  });
});

it("logs one line per run with no secret, address or code", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await runCanary(base, world().deps);
  await runCanary(base, world({ deliver: () => "135791" }).deps);
  expect(log).toHaveBeenCalledTimes(2);
  const text = JSON.stringify(log.mock.calls);
  for (const s of [...SECRETS, "246810", "135791", "fresh@", "v2test", "ibx_"]) expect(text).not.toContain(s);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run canary/test/canary.test.ts`
Expected: FAIL, "Failed to load url ../src/canary".

- [ ] **Step 4: Write `canary/src/canary.ts`**

```ts
// canary/src/canary.ts
// End-to-end check of ShellMail through its public API: a real email with a fresh code reaches an inbox,
// and the API returns that code. A failed check is retried once; then the heartbeat is pinged (or its /fail
// URL). Logs only pass/fail, the failing step, the latency and the attempts: never a token, key, address or code.

export interface CanaryEnv {
  CANARY_MODE: string; // "fresh" or "fixed"
  API_BASE: string;
  FROM_ADDRESS: string;
  FROM_DOMAIN: string;
  FIXED_INBOX_ID?: string;
  CANARY_AGENT_TOKEN?: string;
  RESEND_API_KEY?: string;
  HEARTBEAT_URL?: string;
}

export type Stage = "config" | "create" | "cursor" | "send" | "wait" | "untrusted" | "match" | "delete" | "heartbeat" | "internal";

export interface CanaryResult {
  ok: boolean;
  mode: "fresh" | "fixed";
  stage: Stage | null;
  latency_ms: number | null;
  attempts: number;
}

export interface Deps {
  fetch: typeof fetch;
  now: () => number;
  code: () => string;
  sleep: (ms: number) => Promise<void>;
}

const RESEND_URL = "https://api.resend.com/emails";
const WAIT_S = 60;
const FIXED_WAITS = 2; // list_emails waits per attempt in fixed mode
const ATTEMPTS = 2; // a failure is reported only after two failed checks in a row
const RETRY_DELAY_MS = 60_000;
const TTL = "30m";

class Failed extends Error {
  constructor(readonly stage: Stage) {
    super(stage);
  }
}

// 100000-999999, so the code never starts with 0.
export function randomCode(): string {
  return String(100_000 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 900_000));
}

const defaultDeps: Deps = {
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  code: randomCode,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

async function request(deps: Deps, stage: Stage, url: string, init: RequestInit, ok: number[] = [200]): Promise<{ status: number; json: any }> {
  let res: Response;
  try {
    res = await deps.fetch(url, init);
  } catch {
    throw new Failed(stage);
  }
  const json = await res.json().catch(() => null);
  if (!ok.includes(res.status)) throw new Failed(stage);
  return { status: res.status, json };
}

const configured = (env: CanaryEnv, mode: "fresh" | "fixed") =>
  Boolean(env.CANARY_AGENT_TOKEN && env.RESEND_API_KEY && env.HEARTBEAT_URL && env.API_BASE && env.FROM_DOMAIN && env.FROM_ADDRESS) &&
  (mode === "fresh" || Boolean(env.FIXED_INBOX_ID));

// One check. Returns the failing stage (null on success) and the send-to-fetch latency.
async function check(env: CanaryEnv, mode: "fresh" | "fixed", deps: Deps): Promise<{ stage: Stage | null; latency: number | null }> {
  const headers = { Authorization: `Bearer ${env.CANARY_AGENT_TOKEN}`, "Content-Type": "application/json" };
  const api = (stage: Stage, method: string, path: string, opts: { body?: unknown; ok?: number[] } = {}) =>
    request(deps, stage, `${env.API_BASE}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, opts.ok);
  const fromDomain = encodeURIComponent(env.FROM_DOMAIN);
  // The canary's own mail must be trusted: an ignored or withheld report means verification is broken.
  const codeOf = async (id: string, wait: number): Promise<string | null> => {
    const r = await api("wait", "GET", `/v2/inboxes/${id}/code?wait=${wait}&from_domain=${fromDomain}`, { ok: [200, 409, 422, 504] });
    if (r.status === 409 || r.status === 422) throw new Failed("untrusted");
    if (r.status === 504) throw new Failed("wait");
    return r.json?.code ?? null;
  };

  let created: string | null = null;
  let latency: number | null = null;
  try {
    let id: string;
    let address: string;
    let cursor = "start";
    if (mode === "fresh") {
      const { json } = await api("create", "POST", "/v2/inboxes", { body: { ttl: TTL }, ok: [201] });
      if (!json?.inbox_id || !json?.address) throw new Failed("create");
      id = created = json.inbox_id;
      address = json.address;
    } else {
      id = env.FIXED_INBOX_ID!;
      const { json } = await api("cursor", "GET", "/v2/inboxes");
      const found = (json?.inboxes ?? []).find((i: { inbox_id: string }) => i.inbox_id === id);
      if (!found) throw new Failed("cursor");
      address = found.address;
      const page = await api("cursor", "GET", `/v2/inboxes/${id}/emails?wait=0`);
      cursor = page.json?.latest_email_id ?? "start";
    }

    const code = deps.code();
    await request(deps, "send", RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.FROM_ADDRESS, to: [address], subject: "ShellMail canary", text: `Your ShellMail canary code is ${code}.` }),
    });
    const sentAt = deps.now();

    let got: string | null;
    if (mode === "fresh") {
      got = await codeOf(id, WAIT_S);
    } else {
      // Earlier runs' codes are still in the inbox: wait past the cursor for this run's email,
      // then check wait_for_code returns it as the newest trusted code.
      let arrived = false;
      let withheld = false;
      for (let i = 0; i < FIXED_WAITS && !arrived; i++) {
        const r = await api("wait", "GET", `/v2/inboxes/${id}/emails?after=${encodeURIComponent(cursor)}&wait=${WAIT_S}&from_domain=${fromDomain}`);
        const emails = (r.json?.emails ?? []) as { codes?: string[]; withheld?: string }[];
        withheld ||= emails.some((e) => e.withheld);
        arrived = emails.some((e) => !e.withheld && e.codes?.includes(code));
        cursor = r.json?.latest_email_id ?? cursor;
      }
      if (!arrived) throw new Failed(withheld ? "untrusted" : "wait");
      got = await codeOf(id, 0);
    }
    latency = deps.now() - sentAt;
    if (got !== code) throw new Failed("match");

    if (created) {
      await api("delete", "DELETE", `/v2/inboxes/${created}`);
      created = null;
    }
    return { stage: null, latency };
  } catch (error) {
    return { stage: error instanceof Failed ? error.stage : "internal", latency };
  } finally {
    // A fresh inbox is deleted even when the check failed. Best effort: it expires in 30 minutes anyway.
    if (created) await deps.fetch(`${env.API_BASE}/v2/inboxes/${created}`, { method: "DELETE", headers }).catch(() => undefined);
  }
}

export async function runCanary(env: CanaryEnv, deps: Deps = defaultDeps): Promise<CanaryResult> {
  const mode = env.CANARY_MODE === "fixed" ? "fixed" : "fresh";
  let outcome: { stage: Stage | null; latency: number | null } = { stage: "config", latency: null };
  let attempts = 0;
  if (configured(env, mode)) {
    for (;;) {
      attempts++;
      outcome = await check(env, mode, deps);
      if (outcome.stage === null || attempts >= ATTEMPTS) break;
      await deps.sleep(RETRY_DELAY_MS);
    }
  }
  // Success pings the heartbeat; failure pings /fail, which opens an incident at once.
  if (env.HEARTBEAT_URL) {
    const url = outcome.stage === null ? env.HEARTBEAT_URL : `${env.HEARTBEAT_URL}/fail`;
    const pinged = await deps.fetch(url, { method: "GET" }).then((r) => r.ok, () => false);
    if (!pinged && outcome.stage === null) outcome = { ...outcome, stage: "heartbeat" };
  }
  const result: CanaryResult = { ok: outcome.stage === null, mode, stage: outcome.stage, latency_ms: outcome.latency, attempts };
  console.log("canary", JSON.stringify(result));
  return result;
}
```

- [ ] **Step 5: Run tests**

Run: `npx vitest run canary/test/canary.test.ts && npm run typecheck`
Expected: PASS (13 tests), and typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add canary/src/canary.ts canary/test/canary.test.ts vitest.config.ts tsconfig.json
git commit -m "feat: end-to-end canary check (fresh and fixed modes, retry, heartbeat/fail)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: Canary Worker config

The cadence is set by its own Resend account's free daily limit of 100 emails. Staging runs hourly (24 to 48 emails a day, counting retries). Production runs every 30 minutes (48 to 96 a day) until the canary's Resend account is on a paid plan. After that it can go to every 10 minutes.

**Files:**
- Create: `canary/src/index.ts`, `canary/wrangler.jsonc`

- [ ] **Step 1: Write the entry point**

Create `canary/src/index.ts`:

```ts
// canary/src/index.ts
import { runCanary, type CanaryEnv } from "./canary";

export default {
  async scheduled(_controller: ScheduledController, env: CanaryEnv, ctx: ExecutionContext) {
    ctx.waitUntil(runCanary(env));
  },
} satisfies ExportedHandler<CanaryEnv>;
```

- [ ] **Step 2: Get the staging API URL**

Ask the controller for the staging Worker's public URL. It's the URL used for the Phase 1 Task 16 staging check, a `*.workers.dev` URL for `shellmail-v2-staging`. Use it as `API_BASE` below, and do not guess it.

- [ ] **Step 3: Write `canary/wrangler.jsonc`**

Replace `<STAGING_API_URL>` with the URL from Step 2 before committing.

```jsonc
// The ShellMail v2 canary: a separate Worker. Every command takes -c canary/wrangler.jsonc.
// Secrets (set by Aaron, see docs/monitoring-setup.md): CANARY_AGENT_TOKEN, RESEND_API_KEY (the canary's own
// Resend account), HEARTBEAT_URL; in fixed mode also FIXED_INBOX_ID (an id, not secret: set this way so
// rotating the inbox needs no commit).
{
  "name": "shellmail-canary",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-01",
  "observability": { "enabled": true },
  // Production: a fresh inbox every 30 minutes (the canary's Resend free plan allows 100 emails a day).
  // Deploy only once v2 receives all mail for shellmail.ai.
  "vars": {
    "CANARY_MODE": "fresh",
    "API_BASE": "https://shellmail.ai",
    "FROM_ADDRESS": "ShellMail Canary <canary@canary.shellmail.ai>",
    "FROM_DOMAIN": "shellmail.ai"
  },
  "triggers": { "crons": ["*/30 * * * *"] },
  "env": {
    // Staging routes only exact addresses (the zone catch-all is v1's), so it reuses one keep inbox, hourly
    // (about 80 days to the 2,000-message inbox cap; rotated every 60 days, see docs/monitoring-setup.md).
    "staging": {
      "name": "shellmail-canary-staging",
      "vars": {
        "CANARY_MODE": "fixed",
        "API_BASE": "<STAGING_API_URL>",
        "FROM_ADDRESS": "ShellMail Canary <canary@canary.shellmail.ai>",
        "FROM_DOMAIN": "shellmail.ai"
      },
      "triggers": { "crons": ["7 * * * *"] }
    }
  }
}
```

- [ ] **Step 4: Check the build without deploying**

Run: `npx wrangler deploy -c canary/wrangler.jsonc --env staging --dry-run`
Expected: the output lists the vars `CANARY_MODE`, `API_BASE`, `FROM_ADDRESS` and `FROM_DOMAIN`, and ends with `--dry-run: exiting now.` Nothing is uploaded.

Run: `npm run typecheck`
Expected: exits 0.

- [ ] **Step 5: Commit**

```bash
git add canary/src/index.ts canary/wrangler.jsonc
git commit -m "chore: canary Worker config (production fresh every 30 min, staging fixed hourly)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Deploying it is Aaron's step, in section 5 of `docs/monitoring-setup.md` (Task 14).

---

### Task 11: Sentry options and scrubber

A report may contain:
- the error type and a message, both regex-scrubbed and cut to 200 characters. The scrub replaces secrets (`sma_…`, `smo_…`, `smt_…`), URLs, email addresses, service ids (`ibx_…`, `em_…`, `tok_…`, `own_…`, `ex_…`) and any run of 4 or more digits;
- stack frames (file, function, line, column) and the mechanism;
- the request method and URL path, and the transaction name, with ids replaced by `:id` and query strings dropped;
- the SDK, release (`VERSION`) and environment.

The allowlist drops everything else, whatever the SDK collects.

**Files:**
- Modify: `package.json` (dependency)
- Create: `src/sentry.ts`, `test/sentry.test.ts`

- [ ] **Step 1: Install the SDK**

Run: `npm install @sentry/cloudflare@^11.29.0`
Expected: `package.json` gains `"@sentry/cloudflare": "^11.29.0"` under dependencies. The compatibility date (2026-12-01) is after 2026-08-04, so `nodejs_compat`, which the SDK needs, is already on.

- [ ] **Step 2: Write the failing test**

Create `test/sentry.test.ts`:

```ts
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
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npx vitest run test/sentry.test.ts`
Expected: FAIL, "Failed to load url ../src/sentry".

- [ ] **Step 4: Write `src/sentry.ts`**

```ts
// src/sentry.ts
// Error reports to Sentry, off unless SENTRY_DSN is set. A report keeps only: error type, a scrubbed
// message (scrubText), stack frames (file, function, line, column), mechanism, request method and path with
// ids replaced, transaction name with ids replaced, SDK, release and environment. Headers (Authorization),
// cookies, bodies, query strings, user, IP, tags, extras, contexts, breadcrumbs and local variables are all
// dropped, whatever the SDK collected. captureMessage is called only with constant names.
import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions, Event, Exception, StackFrame } from "@sentry/cloudflare";
import type { Env } from "./env";
import { VERSION } from "./version";

const MAX_TEXT = 200;
const ID = /\b(?:ibx|em|tok|own|ex)_[a-z0-9]+\b/gi;

// Free text from an error: whatever it says, these never leave.
export function scrubText(s: string): string {
  return s
    .replace(/\bsm[aot]_[A-Za-z0-9_-]+/g, "<secret>")
    .replace(/\bhttps?:\/\/\S+/gi, "<url>")
    .replace(/[^\s@<>()"']+@[^\s@<>()"']+/g, "<email>")
    .replace(ID, ":id")
    .replace(/\d{4,}/g, "<n>")
    .slice(0, MAX_TEXT);
}

const template = (s: string) => s.replace(ID, ":id");

const frame = (f: StackFrame): StackFrame => ({ filename: f.filename, function: f.function, lineno: f.lineno, colno: f.colno, in_app: f.in_app });

const exception = (e: Exception): Exception => ({
  type: e.type,
  value: e.value === undefined ? undefined : scrubText(e.value),
  mechanism: e.mechanism && { type: e.mechanism.type, handled: e.mechanism.handled },
  stacktrace: e.stacktrace && { frames: e.stacktrace.frames?.map(frame) },
});

// Allowlist: builds a new event from the few fields that may leave the Worker.
export function scrubEvent<T extends Event>(event: T): T {
  const url = event.request?.url;
  const clean: Event = {
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    level: event.level,
    release: event.release,
    environment: event.environment,
    sdk: event.sdk,
    transaction: event.transaction === undefined ? undefined : template(event.transaction),
    message: event.message === undefined ? undefined : scrubText(event.message),
    exception: event.exception && { values: event.exception.values?.map(exception) },
    request: event.request && { method: event.request.method, url: url === undefined ? undefined : template(url.split(/[?#]/)[0]!) },
  };
  return clean as T;
}

// Tests set a transport here to see what would be sent through the real Worker.
export const sentryTest: { transport?: CloudflareOptions["transport"] } = {};

export function sentryOptions(env: Env): CloudflareOptions {
  return {
    dsn: env.SENTRY_DSN,
    enabled: Boolean(env.SENTRY_DSN),
    environment: env.SENTRY_ENVIRONMENT,
    release: VERSION,
    // SDK 11: dataCollection replaces sendDefaultPii. Collect nothing; scrubEvent is the guarantee.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    beforeBreadcrumb: () => null,
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: () => null,
    // A busy inbox defers mail on purpose (the sender retries): not a fault.
    ignoreErrors: [/inbound_transient_failure: InboxBusy/],
    ...(sentryTest.transport ? { transport: sentryTest.transport } : {}),
  };
}

// The calls the rest of the code makes. An object, so tests can spy on it.
export const report = {
  error(error: unknown): void {
    Sentry.captureException(error);
  },
  message(name: "mail_send_failed" | "mailer_misconfigured"): void {
    Sentry.captureMessage(name, "error");
  },
};
```

If `npm run typecheck` rejects a `dataCollection` key or its shape (the option's exact type may differ between 11.x releases), delete only that key and report it to the controller. Keep `userInfo: false`, which the test asserts. Do not loosen `scrubEvent` or `scrubText`.

- [ ] **Step 5: Run tests**

Run: `npx vitest run test/sentry.test.ts && npm run typecheck`
Expected: PASS (4 tests), and typecheck exits 0.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json src/sentry.ts test/sentry.test.ts
git commit -m "feat: Sentry options with an allowlist and regex scrubber (off without SENTRY_DSN)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Wire Sentry into the Worker

**Files:**
- Modify: `src/index.ts`, `src/api/app.ts` (function `createApp`, its `onError`), `src/mailer.ts` (function `getMailer`), `wrangler.jsonc`, `test/sentry.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `test/sentry.test.ts`:
- add `afterEach, vi` to the `vitest` import;
- add `env` from `cloudflare:workers`;
- add `report` and `sentryTest` to the existing `../src/sentry` import;
- add these imports:

```ts
import { env } from "cloudflare:workers";
import { getMailer, memoryOutbox } from "../src/mailer";
import { call } from "./helpers";
import { callWith } from "./metrics-helpers";
```

Then append:

```ts
describe("reporting", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sentryTest.transport = undefined;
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
    sentryTest.transport = capture(sent);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(memoryOutbox, "push").mockImplementation((mail) => {
      throw new Error(`boom_${mail.to.split("@")[0]}`);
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
    sentryTest.transport = capture(sent);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 500 }));
    const live = { ...env, SENTRY_DSN: DSN, MAILER_MODE: "resend", RESEND_API_KEY: "re_test" } as Env;
    const post = (email: string) => callWith("POST", "/v2/owners", { body: { email }, env: live });
    expect((await Promise.all([post("first@example.com"), post("second@example.com")])).map((r) => r.status)).toEqual([502, 502]);
    expect(events(sent).filter((e) => e.includes("mail_send_failed"))).toHaveLength(2);
  });
});
```

(The stubbed `fetch` affects only Resend: the injected transport does not use `fetch`.)

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/sentry.test.ts`
Expected: FAIL on the five new tests (`report.error` and `report.message` are never called, and no events are sent).

- [ ] **Step 3: Report from `createApp`'s `onError`**

In `src/api/app.ts`, add `import { report } from "../sentry";`. In `createApp`, in the `app.onError` handler, add this directly after `console.error("unhandled error", err);`:

```ts
    report.error(err);
```

ApiErrors return before this line, so expected refusals (401, 404, 429 and so on) are never reported.

- [ ] **Step 4: Report mail failures from `getMailer`**

In `src/mailer.ts`, add `import { report } from "./sentry";`. In `getMailer`:
- directly after `console.error("mailer_misconfigured");`, add `report.message("mailer_misconfigured");`
- directly after `console.error("mail_send_failed", "network", String(err));`, add `report.message("mail_send_failed");`
- directly after `console.error("mail_send_failed", res.status);`, add `report.message("mail_send_failed");`

- [ ] **Step 5: Wrap the Worker**

Change `src/index.ts` to the following, keeping any handler changes other branches have made. Only the wrapper is new:

```ts
// src/index.ts
import * as Sentry from "@sentry/cloudflare";
import type { Env } from "./env";
import { app } from "./api/router";
import { handleEmail } from "./inbound/handler";
import { runRetention } from "./retention";
import { sentryOptions } from "./sentry";

const handler = {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
    await handleEmail(message, env);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runRetention(env));
  },
} satisfies ExportedHandler<Env>;

// Errors from every entry point go to Sentry when SENTRY_DSN is set; see src/sentry.ts for what may be sent.
export default Sentry.withSentry(sentryOptions, handler);
```

- [ ] **Step 6: Run the Sentry tests**

Run: `npx vitest run test/sentry.test.ts`
Expected: PASS (9 tests).

**If either concurrent test fails** (one event missing, or both on one request), the SDK lost the request's client after an `await`. Apply this fallback, then rerun:
1. In `src/api/app.ts`:
   - add `sentry?: ReturnType<typeof Sentry.getClient>` to `Variables` (with `import * as Sentry from "@sentry/cloudflare";`);
   - in `createApp`, before any route, add `app.use(async (c, next) => { c.set("sentry", Sentry.getClient()); await next(); });`, which reads the client synchronously at request entry;
   - in `onError`, call `report.error(err, c.get("sentry"))`.
2. In `src/sentry.ts`, change `report.error` to `error(error: unknown, client?: ReturnType<typeof Sentry.getClient>) { if (client) client.captureException(error); else Sentry.captureException(error); }`.
3. For mail failures, give `getMailer` an optional second parameter `client?: ReturnType<typeof Sentry.getClient>`. Have its `report.message` calls use `client?.captureMessage(name, "error") ?? Sentry.captureMessage(name, "error")`, and pass `c.get("sentry")` from `issueCode`.
4. Tell the controller the fallback was needed.

- [ ] **Step 7: Name the environments**

In `wrangler.jsonc`, add `"SENTRY_ENVIRONMENT": "production"` to the top-level `"vars"` and `"SENTRY_ENVIRONMENT": "staging"` to `env.staging.vars`.

- [ ] **Step 8: Run the whole suite**

Run: `npm test && npm run typecheck`
Expected: PASS, 0 failed, and typecheck exits 0. Every existing test now goes through `withSentry` with Sentry disabled. If an existing test fails only because of the wrapper (for example, a spy on `env.DB` that the SDK's binding instrumentation bypasses), stop and report the test name to the controller. Do not change the test.

- [ ] **Step 9: Check the build**

Run: `npx wrangler deploy --env staging --dry-run`
Expected: the bindings include `env.METRICS (shellmail_v2_staging_events)` and the var `SENTRY_ENVIRONMENT`, and the output ends with `--dry-run: exiting now.` Note the printed `Total Upload` size in the task report: Sentry adds to the bundle, which matters on Workers Free (3 MB compressed).

- [ ] **Step 10: Commit**

```bash
git add src/index.ts src/api/app.ts src/mailer.ts wrangler.jsonc test/sentry.test.ts
git commit -m "feat: report unexpected errors and mail send failures to Sentry

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: Alert rules

**Files:**
- Create: `docs/alerts.md`

- [ ] **Step 1: Write the document**

```markdown
# Alert rules

Who is paged: Aaron, the only on-call person. "Page" means a push notification from the Better Stack or Sentry
phone app plus an email. "Weekly" means it shows up in the readout (`node scripts/metrics-summary.mjs`,
Mondays) and pages no one: Analytics Engine has no alerting of its own.

| # | Alert | Signal source | Threshold | Where it goes |
|---|---|---|---|---|
| 1 | Canary failing | Better Stack heartbeat. The canary Worker retries a failed check once, then pings `HEARTBEAT_URL/fail`; it pings `HEARTBEAT_URL` on success | Two failed checks in a row (one run) open an incident at once through `/fail`. A run that never pings opens one after period + grace. Staging: period 60 min, grace 75 min. Production: period 30 min, grace 35 min (until the cadence changes; grace is always at least period + 3 min, since a run takes up to about 5 minutes) | Page (Better Stack on-call: push + email) |
| 2 | Service down | Better Stack uptime monitor on `GET /health` | 2 failed checks in a row (check every 3 min, from 2+ regions); the response must be 200 and contain `"ok":true` | Page (Better Stack) |
| 3 | Error rate spike | Sentry: events from `report.error` (unexpected API errors) and uncaught errors from the email and scheduled handlers | More than 10 error events in 10 minutes, per environment: a metric alert if the plan has them, otherwise an issue alert "seen more than 10 times in 10 minutes". Plus Sentry's default "new issue" alert | Page (Sentry: push + email) |
| 4 | Signup broken (Resend send failures) | Sentry messages `mail_send_failed` and `mailer_misconfigured` from `src/mailer.ts`. Weekly: `owner_code_email` with `result` failed or misconfigured | Sentry issue alert: `mailer_misconfigured` at least once, or `mail_send_failed` at least 3 times in 15 minutes | Page (Sentry) |
| 5 | wait_for_code success below baseline | Analytics Engine `wait_for_code` with `synthetic = false` | Weekly: success rate (code + link over code + link + timeout + unreadable + no_code_found) below 80%, or more than 10 points below the 4-week average once there are 4 weeks of data | Weekly readout; Aaron opens an issue |
| 6 | Forgery spike | Analytics Engine `forgery_caught` | Weekly: more than 3 times the prior week, or 10+ when the prior week had none (the readout prints SPIKE) | Weekly readout; Aaron checks the audit log for the owners involved |
| 7 | Spend near a limit | Cloudflare billing and usage notifications; Resend usage emails (both accounts); Sentry quota emails; Better Stack plan limits | Cloudflare: 80% of the monthly budget Aaron sets (see `docs/monitoring-setup.md`). Resend and Sentry: their own quota warnings. Sentry is also capped by a per-key rate limit | Email to Aaron |

## Notes

- Rule 1 covers the whole path: public API, Email Routing, inbound Worker, D1, `wait_for_code`, Resend.
  A failure names its step in the canary Worker's logs (`npx wrangler tail -c canary/wrangler.jsonc --env staging`):
  - `create`, `cursor`, `send`, `wait`, `match`, `delete`, `heartbeat`, `config`, `internal`: a failed step, as named.
  - `untrusted`: the canary's own mail came back ignored or withheld. Sender verification or anchoring is
    broken, or the canary's Resend DKIM changed.
  - `send`: the canary's Resend account is down or its key was revoked. It doesn't tell you about signups,
    which use a different Resend account (rule 4).
  - `wait` while Resend reports the send as accepted: check the canary account's Resend suppression list. An
    address that once hard-bounced, such as a rotated-out fixed inbox, is suppressed silently from then on.
- Rules 5 and 6 are not automated in this phase. To automate them later: a scheduled Worker that runs the
  readout's SQL and pings a second Better Stack heartbeat only while the numbers are in range.
- Nothing in any alert carries email content. The heartbeat carries nothing, Sentry events are scrubbed
  (`src/sentry.ts`), and metrics are a closed vocabulary (`src/metrics.ts`).
- The status page shows two components: "API" (monitor 2, `/health`) and "Email delivery" (monitor 1, the
  canary heartbeat).
```

- [ ] **Step 2: Commit**

```bash
git add docs/alerts.md
git commit -m "docs: alert rules

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14: Manual setup checklists

The plan never creates accounts. This document is what Aaron follows in his own browser and Terminal.

**Files:**
- Create: `docs/monitoring-setup.md`

- [ ] **Step 1: Write the document**

````markdown
# Monitoring setup (manual, done by Aaron)

You do everything here yourself, in your own browser and Terminal. Claude never creates these accounts or
sees these secrets:
- Each `wrangler secret put` prompts for the value. Paste it there, never in a chat or a file.
- Shell variables holding secrets are read with `read -s`, so they stay out of your shell history.
- Do staging first; production waits for the v2 cutover.

## 1. Better Stack (uptime, heartbeat, status page)

- [ ] Create a Better Stack account (Uptime). Install its phone app and allow notifications.
- [ ] On-call: you, with push + email (add SMS if you want it).
- [ ] **Uptime monitor (staging):** type "Keyword", URL `<staging Worker URL>/health`, keyword `"ok":true`,
      check every 3 minutes from at least 2 regions, alert after 2 failed checks.
- [ ] **Heartbeat (staging canary):** name `shellmail-canary-staging`, period 60 minutes, grace 75 minutes.
      Copy its URL (`https://uptime.betterstack.com/api/v1/heartbeat/...`). It is a secret: anyone holding it
      can keep the alert quiet. It goes into the canary in section 5. The canary also calls `<URL>/fail`
      after two failed checks, which opens an incident at once.
- [ ] **Status page:** two components, "API" (the uptime monitor) and "Email delivery" (the heartbeat).
      Optional custom domain `status.shellmail.ai`: add the CNAME Better Stack shows to the shellmail.ai zone in
      Cloudflare, with the proxy off (grey cloud).
- [ ] Production (at cutover): an uptime monitor on `https://shellmail.ai/health`, and a heartbeat
      `shellmail-canary` with period 30 minutes and grace 35 minutes. If the canary cadence changes, keep grace
      at least period + 3 minutes. Add both to the status page.

## 2. Sentry (error reports)

- [ ] Create a Sentry account and a project named `shellmail-v2`, platform "Cloudflare Workers".
- [ ] Project settings → Security & Privacy: turn on "Data Scrubber", "Use Default Scrubbers" and
      "Prevent Storing of IP Addresses". The Worker already strips these; this is a second layer.
- [ ] Project settings → Client Keys (DSN) → Configure → Rate limit: 60 events per minute, so a crash loop
      can't use up the monthly quota.
- [ ] Alerts (see `docs/alerts.md`, rules 3 and 4):
  - Issue alert: "A new issue is created" → email + push.
  - Error spike: if your plan offers metric alerts, "number of errors > 10 in 10 minutes", per environment.
    Otherwise, an issue alert "the issue is seen more than 10 times in 10 minutes". Either way → email + push.
  - Issue alert: message equals `mailer_misconfigured`, any occurrence → email + push.
  - Issue alert: message equals `mail_send_failed`, 3 or more events in 15 minutes → email + push.
- [ ] Install the Sentry phone app and sign in.
- [ ] Copy the project's DSN, then in your Terminal, in `~/shellmail-v2`:
      ```bash
      npx wrangler secret put SENTRY_DSN --env staging
      ```
- [ ] After the staging deploy, compare inbound CPU time before and after Sentry (dashboard → Workers →
      shellmail-v2-staging → Observability, email invocations, CPU time p50 and p99). Inbound already uses
      8–23 ms against Workers Free's 10 ms. Don't recommend Workers Free to self-hosters with Sentry on
      until this is measured.

## 3. Cloudflare billing and usage notifications

- [ ] Dashboard → Manage Account → Billing: set a monthly budget you are comfortable with.
- [ ] Dashboard → Notifications → Add "Usage Based Billing", once per product used. Threshold: 80% of what
      your budget allows; deliver to your email. Notification names change from time to time, so pick the
      closest match. The products:
  - Workers: requests and CPU time.
  - D1: rows read, rows written, storage.
  - R2: Class A and Class B operations, storage.
  - Workers Analytics Engine: data points written, read queries.
- [ ] Analytics Engine: the dataset is created on its first write after deploy. Nothing to set up.

## 4. Resend for the canary (a separate account)

The canary sends from its own Resend account, so it never uses up the daily quota signup codes depend on.

- [ ] Create a second Resend account (for example with a `+canary` alias of your email).
- [ ] Domains → Add domain `canary.shellmail.ai`. Add the DNS records Resend shows (DKIM, SPF/MX for its
      return path) to the shellmail.ai zone in Cloudflare, and wait for "Verified". This doesn't touch
      shellmail.ai's own mail records.
- [ ] API Keys → Create: name `canary`, permission "Sending access", domain `canary.shellmail.ai`.
- [ ] Limits: the free plan allows 100 emails a day. The canary sends at most 48 a day on staging (hourly,
      plus retries) and at most 96 in production (every 30 minutes, plus retries). Go to every 10 minutes in
      production only on a paid plan.
- [ ] Suppression: Resend stops sending to an address that hard-bounced. If the canary fails at `wait` while
      Resend shows the email as sent, check this account's suppression list.

## 5. Staging canary (fixed mode)

This uses the staging Worker URL and the `v2test.shellmail.ai` mail domain. First, in your Terminal:

```bash
API=<staging Worker URL>
read -s CANARY_EMAIL && export CANARY_EMAIL   # a mailbox you control, used for nothing else
```

- [ ] **Canary owner:**
      ```bash
      curl -s -X POST "$API/v2/owners" -H 'Content-Type: application/json' -d "{\"email\":\"$CANARY_EMAIL\"}"
      read -s CODE                              # the 6-digit code from the email
      curl -s -X POST "$API/v2/owners/verify" -H 'Content-Type: application/json' \
        -d "{\"email\":\"$CANARY_EMAIL\",\"code\":\"$CODE\",\"intended_use\":\"codes\"}" | tee /dev/tty | pbcopy
      ```
      This prints the result once and copies it to the clipboard. Put it straight into your password manager,
      then run `read -s CANARY_TOKEN && export CANARY_TOKEN` and paste the `agent_token`. The `owner_key` stays
      in the password manager.
- [ ] **Keep inbox:**
      ```bash
      curl -s -X POST "$API/v2/inboxes" -H "Authorization: Bearer $CANARY_TOKEN" -H 'Content-Type: application/json' -d '{"keep":true,"for":"shellmail.ai"}'
      ```
      Note the `inbox_id` and `address`, and today's date (for rotation, below).
- [ ] **Exact routing rule:** Cloudflare dashboard → shellmail.ai → Email → Email Routing → Routing rules →
      Create address: the inbox's address on `v2test.shellmail.ai`, action "Send to a Worker", destination
      `shellmail-v2-staging`. Do not touch the catch-all, which belongs to v1.
- [ ] **Mark canary traffic as synthetic in metrics.** Find the canary owner's id and set it on the main
      Worker. The id is not secret; `secret put` just keeps it out of the repository.
      ```bash
      npx wrangler d1 execute shellmail-v2-staging --remote --env staging --command "SELECT id FROM owners WHERE email = '$CANARY_EMAIL'"
      npx wrangler secret put CANARY_OWNER_ID --env staging
      ```
- [ ] **Canary settings** (each prompts for the value):
      ```bash
      npx wrangler secret put CANARY_AGENT_TOKEN -c canary/wrangler.jsonc --env staging
      npx wrangler secret put RESEND_API_KEY -c canary/wrangler.jsonc --env staging     # the canary account's key
      npx wrangler secret put HEARTBEAT_URL -c canary/wrangler.jsonc --env staging
      npx wrangler secret put FIXED_INBOX_ID -c canary/wrangler.jsonc --env staging     # not secret; no commit needed to rotate
      ```
- [ ] **Deploy** (main Worker first):
      ```bash
      npx wrangler deploy --env staging
      npx wrangler deploy -c canary/wrangler.jsonc --env staging
      npx wrangler tail -c canary/wrangler.jsonc --env staging
      ```
      Within the hour the tail shows `canary {"ok":true,"mode":"fixed","stage":null,...}` and the Better Stack
      heartbeat turns "Up".

### Rotating the fixed inbox every 60 days (staging only)

The keep inbox stops accepting mail at 2,000 messages, and Phase 1 has no per-message delete. At 24 to 48
emails a day, that's 41 to 83 days. Rotate every 60 days and set a calendar reminder:

1. Create a new keep inbox (the `curl` above) and add its exact routing rule. Never reuse an old address:
   Resend suppresses addresses that bounced.
2. Run `npx wrangler secret put FIXED_INBOX_ID -c canary/wrangler.jsonc --env staging` with the new id. This
   redeploys the canary with the new value.
3. Wait for one passing run in `wrangler tail`.
4. Delete the old inbox with `curl -s -X DELETE "$API/v2/inboxes/<old inbox_id>" -H "Authorization: Bearer $CANARY_TOKEN"`,
   then delete its routing rule.

If you forget, the canary starts failing at `wait` once the inbox is full, and the heartbeat alert fires.
That's noisy but safe.

## 6. Production canary (fresh mode, at cutover)

Only once v2 receives all mail for shellmail.ai. Do the same owner setup as section 5 against
`https://shellmail.ai`, without the keep inbox or routing rule. Then:

```bash
npx wrangler secret put CANARY_OWNER_ID
npx wrangler secret put SENTRY_DSN
npx wrangler secret put TELEMETRY_IP_SALT          # a random value, e.g. from: openssl rand -hex 32
npx wrangler secret put CANARY_AGENT_TOKEN -c canary/wrangler.jsonc
npx wrangler secret put RESEND_API_KEY -c canary/wrangler.jsonc
npx wrangler secret put HEARTBEAT_URL -c canary/wrangler.jsonc
npx wrangler deploy -c canary/wrangler.jsonc
```

Then remove the staging canary: `npx wrangler delete -c canary/wrangler.jsonc --env staging`.

## 7. Where every setting lives

| Setting | Secret? | Worker | Command (in your Terminal, in ~/shellmail-v2) |
|---|---|---|---|
| `SENTRY_DSN` | low | main | `npx wrangler secret put SENTRY_DSN --env staging` |
| `TELEMETRY_IP_SALT` | yes | main (hosted only) | `npx wrangler secret put TELEMETRY_IP_SALT --env staging` |
| `CANARY_OWNER_ID` | no (an id) | main | `npx wrangler secret put CANARY_OWNER_ID --env staging` |
| `RESEND_API_KEY` (signup account, exists already) | yes | main | unchanged |
| `CANARY_AGENT_TOKEN` | yes | canary | `npx wrangler secret put CANARY_AGENT_TOKEN -c canary/wrangler.jsonc --env staging` |
| `RESEND_API_KEY` (canary account, sending only) | yes | canary | `npx wrangler secret put RESEND_API_KEY -c canary/wrangler.jsonc --env staging` |
| `HEARTBEAT_URL` | yes | canary | `npx wrangler secret put HEARTBEAT_URL -c canary/wrangler.jsonc --env staging` |
| `FIXED_INBOX_ID` | no (an id) | canary (staging only) | `npx wrangler secret put FIXED_INBOX_ID -c canary/wrangler.jsonc --env staging` |
| `CF_ACCOUNT_ID`, `CF_API_TOKEN` | token: yes | none: your shell only, for the readout | see section 8 |

For production, drop `--env staging`. Ids can be `vars` in the wrangler file instead, if you prefer them committed.

## 8. Weekly readout

- [ ] Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom: permission
      "Account · Account Analytics · Read", your account only. Store it in your password manager.
- [ ] Each Monday, in your Terminal:
      ```bash
      export CF_ACCOUNT_ID=<your account id>
      read -s CF_API_TOKEN && export CF_API_TOKEN
      node scripts/metrics-summary.mjs --env staging
      ```
      The profile line needs `wrangler login`.
````

- [ ] **Step 2: Commit**

```bash
git add docs/monitoring-setup.md
git commit -m "docs: manual monitoring setup checklists

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 15: Weekly metrics readout

**Files:**
- Create: `scripts/metrics-summary.mjs`, `scripts/metrics-summary.test.mjs`
- Modify: `package.json` (script `test:scripts`)

- [ ] **Step 1: Write the failing test**

Create `scripts/metrics-summary.test.mjs`:

```js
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
```

Add to `package.json` `"scripts"`:

```json
    "test:scripts": "node --test scripts/*.test.mjs",
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm run test:scripts`
Expected: FAIL, `Cannot find module '.../scripts/metrics-summary.mjs'`.

- [ ] **Step 3: Write the script**

Create `scripts/metrics-summary.mjs`:

```js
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
```

- [ ] **Step 4: Run tests**

Run: `npm run test:scripts`
Expected: PASS: `# pass 4`, `# fail 0`.

Run: `node scripts/metrics-summary.mjs --env staging --print-sql`
Expected: prints the 13 Analytics Engine queries and the D1 query, each preceded by `-- <name>`. No network calls.

- [ ] **Step 5: Commit**

```bash
git add scripts/metrics-summary.mjs scripts/metrics-summary.test.mjs package.json
git commit -m "feat: weekly metrics readout with client funnel

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Aaron's first real run (section 8 of `docs/monitoring-setup.md`, in his Terminal) confirms the SQL against the live API. If Analytics Engine rejects a query, the error names it: fix that query and its test.

---

### Task 16: Telemetry receiving route

`POST /v2/telemetry` is public and unauthenticated. The body must be exactly:

```json
{"schema": 1, "version": "2.0.0", "inbox_count_bucket": 10, "profile_counts_bucketed": {"sandbox": 10, "reader": 0, "full": 0}}
```

Counts must be one of `0, 1, 10, 100, 1000, 10000, 100000` (each means "at most n"). Anything else is `400 invalid_telemetry`. The version is recorded by name only if it is in `KNOWN_VERSIONS`; otherwise it's recorded as `other`.

Rate limits:
- **Per sender:** 200 a day, keyed by a salted, daily-rotating SHA-256 of `CF-Connecting-IP`. The raw IP is never stored; `rate_events` rows live 25 hours. Self-hosted Workers share Cloudflare's egress IPs, so many deployments can look like one sender. The per-sender limit is therefore set high, and mainly stops floods from outside Workers.
- **Global:** 5,000 a day.

Counts from this route are directional, not exact.

**Files:**
- Create: `src/api/telemetry.ts`, `test/telemetry-route.test.ts`
- Modify: `src/policy.ts` (`ROUTES`), `src/api/router.ts`, `test/policy-matrix.test.ts` (`MATRIX`, `BODIES`), `test/metrics-sweep.test.ts`

- [ ] **Step 1: Write the failing test**

Create `test/telemetry-route.test.ts`:

```ts
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { GLOBAL_PER_DAY, PER_SENDER_PER_DAY, parseReport, senderKey } from "../src/api/telemetry";
import { call } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

const REPORT = { schema: 1, version: "2.0.0", inbox_count_bucket: 10, profile_counts_bucketed: { sandbox: 10, reader: 0, full: 1 } };
const IP = "203.0.113.7";
const fromIp = (body: unknown, ip = IP) => callWith("POST", "/v2/telemetry", { body, headers: { "CF-Connecting-IP": ip } });
const fill = (key: string, n: number) =>
  env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2) INSERT INTO rate_events (key, ts) SELECT ?1, ?3 FROM n")
    .bind(key, n, new Date().toISOString())
    .run();

it("accepts a well-formed report and records only its buckets", async () => {
  const m = captureMetrics();
  const r = await fromIp(REPORT);
  expect([r.status, r.json]).toEqual([202, { ok: true }]);
  expect(m.of("telemetry_report")).toEqual([["2.0.0", "10", "10", "0", "1"]]);
});

it("records an unknown version as other", async () => {
  const m = captureMetrics();
  await fromIp({ ...REPORT, version: "9.9.9" });
  expect(m.of("telemetry_report")).toEqual([["other", "10", "10", "0", "1"]]);
});

const { version: _version, ...noVersion } = REPORT;

it.each([
  ["an extra field", { ...REPORT, address: "abc@x.com" }],
  ["an extra profile", { ...REPORT, profile_counts_bucketed: { ...REPORT.profile_counts_bucketed, admin: 1 } }],
  ["a missing field", noVersion],
  ["a count that is not a bucket", { ...REPORT, inbox_count_bucket: 7 }],
  ["a count as a string", { ...REPORT, inbox_count_bucket: "10" }],
  ["a domain as the version", { ...REPORT, version: "acme.com" }],
  ["another schema", { ...REPORT, schema: 2 }],
  ["an array", [REPORT]],
])("refuses %s", async (_name, body) => {
  const m = captureMetrics();
  const r = await fromIp(body);
  expect([r.status, r.json.error]).toEqual([400, "invalid_telemetry"]);
  expect(m.points).toEqual([]);
});

it("refuses a body over 512 bytes", () => {
  expect(parseReport(JSON.stringify(REPORT))).toEqual(REPORT);
  expect(parseReport(JSON.stringify(REPORT) + " ".repeat(600))).toBeNull();
});

it("never stores the sender's IP, only a salted hash that changes daily", async () => {
  await fromIp(REPORT);
  const keys = (await env.DB.prepare("SELECT key FROM rate_events").all<{ key: string }>()).results.map((r) => r.key);
  expect(keys).toContain(await senderKey(env, IP));
  expect(keys.join(" ")).not.toContain("203.0.113");
  expect(await senderKey(env, IP)).not.toBe(await senderKey(env, IP, new Date(Date.now() + 86_400_000)));
  expect(await senderKey({ ...env, TELEMETRY_IP_SALT: "a" }, IP)).not.toBe(await senderKey({ ...env, TELEMETRY_IP_SALT: "b" }, IP));
});

it("limits each sender per day", async () => {
  await fill(await senderKey(env, IP), PER_SENDER_PER_DAY);
  expect((await fromIp(REPORT)).json.error).toBe("rate_limited");
  expect((await fromIp(REPORT, "198.51.100.1")).status).toBe(202);
});

it("limits all senders together per day", async () => {
  await fill("telemetry-all", GLOBAL_PER_DAY);
  expect((await fromIp(REPORT, "198.51.100.2")).json.error).toBe("rate_limited");
});

it("writes nothing to the audit log", async () => {
  await call("POST", "/v2/telemetry", { body: REPORT });
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>();
  expect(row!.n).toBe(0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/telemetry-route.test.ts`
Expected: FAIL, "Failed to load url ../src/api/telemetry".

- [ ] **Step 3: Write the handler**

Create `src/api/telemetry.ts`:

```ts
// src/api/telemetry.ts
// POST /v2/telemetry: weekly opt-in reports from self-hosted deployments (src/telemetry.ts sends them).
// Public and unauthenticated: rate limited per sender and globally, and accepts exactly one small shape of
// bucketed counts. Nothing is stored but the counter (src/metrics.ts) and, for rate limiting, a salted hash
// of the IP that changes daily (rate_events rows live 25 hours). Never the IP itself, never the body.
// Self-hosted Workers share Cloudflare egress IPs, so the per-sender limit is high and the counts directional.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import type { Env } from "../env";
import { sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { HOUR, checkRate } from "../lib/ratelimit";
import { COUNT_BUCKETS, track } from "../metrics";
import { KNOWN_VERSIONS } from "../version";

export const PER_SENDER_PER_DAY = 200;
export const GLOBAL_PER_DAY = 5000;
const MAX_BYTES = 512;
const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const FIELDS = ["schema", "version", "inbox_count_bucket", "profile_counts_bucketed"] as const;
const PROFILES = ["sandbox", "reader", "full"] as const;
type CountBucket = (typeof COUNT_BUCKETS)[number];

export interface TelemetryReport {
  schema: 1;
  version: string;
  inbox_count_bucket: CountBucket;
  profile_counts_bucketed: Record<(typeof PROFILES)[number], CountBucket>;
}

const isBucket = (v: unknown): v is CountBucket => (COUNT_BUCKETS as readonly unknown[]).includes(v);

const hasExactly = (o: unknown, keys: readonly string[]): o is Record<string, unknown> =>
  typeof o === "object" && o !== null && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

export function parseReport(text: string): TelemetryReport | null {
  if (text.length > MAX_BYTES) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!hasExactly(body, FIELDS)) return null;
  if (body.schema !== 1 || typeof body.version !== "string" || !VERSION_RE.test(body.version) || !isBucket(body.inbox_count_bucket)) return null;
  const p = body.profile_counts_bucketed;
  if (!hasExactly(p, PROFILES) || !PROFILES.every((k) => isBucket(p[k]))) return null;
  return body as unknown as TelemetryReport;
}

// The rate-limit key for a sender: a salted hash of its IP that changes every UTC day.
export async function senderKey(env: Env, ip: string, at = new Date()): Promise<string> {
  const day = at.toISOString().slice(0, 10);
  return `telemetry-ip:${(await sha256Hex(`${env.TELEMETRY_IP_SALT ?? ""}|${day}|${ip}`)).slice(0, 32)}`;
}

const invalid = () =>
  new ApiError(400, "invalid_telemetry", "That is not a ShellMail telemetry report.", "Send exactly {schema, version, inbox_count_bucket, profile_counts_bucketed} as described in the README.");

export async function receiveTelemetry(c: Context<AppEnv>) {
  // Before the body is read, so a flood costs a few indexed counts per request.
  await checkRate(c.env.DB, await senderKey(c.env, c.req.header("CF-Connecting-IP") ?? "unknown"), PER_SENDER_PER_DAY, 24 * HOUR);
  await checkRate(c.env.DB, "telemetry-all", GLOBAL_PER_DAY, 24 * HOUR);
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_BYTES) throw invalid();
  const report = parseReport(await c.req.text());
  if (!report) throw invalid();
  const known = (KNOWN_VERSIONS as readonly string[]).includes(report.version);
  track(c.env, "telemetry_report", {
    version: known ? (report.version as (typeof KNOWN_VERSIONS)[number]) : "other",
    inboxes: report.inbox_count_bucket,
    sandbox_tokens: report.profile_counts_bucketed.sandbox,
    reader_tokens: report.profile_counts_bucketed.reader,
    full_tokens: report.profile_counts_bucketed.full,
  });
  return c.json({ ok: true }, 202);
}
```

Without `TELEMETRY_IP_SALT` (tests, self-hosters), the hash is still unsalted-but-dated. Over the IPv4 space it can be reversed, which is why the hosted service sets the salt (`docs/monitoring-setup.md`, section 6).

- [ ] **Step 4: Register it in policy and the router**

In `src/policy.ts`, add this to `ROUTES`, with the other `auth: "none"` routes:

```ts
  "POST /v2/telemetry": { auth: "none" },
```

In `src/api/router.ts`, add `import { receiveTelemetry } from "./telemetry";` and add this after the `GET /health` registration:

```ts
register(app, "POST /v2/telemetry", receiveTelemetry);
```

- [ ] **Step 5: Add the matrix row**

In `test/policy-matrix.test.ts`:
- in `MATRIX`, after `"POST /v2/owners/recover": open([202]),`, add `"POST /v2/telemetry": open([202]),`
- in `BODIES`, add:

```ts
  "POST /v2/telemetry": { schema: 1, version: "2.0.0", inbox_count_bucket: 1, profile_counts_bucketed: { sandbox: 1, reader: 0, full: 0 } },
```

- [ ] **Step 6: Extend the vocabulary sweep to telemetry**

In `test/metrics-sweep.test.ts`, directly before `await runRetention(env);`, add:

```ts
  await callWith("POST", "/v2/telemetry", {
    body: { schema: 1, version: "2.0.0", inbox_count_bucket: 10, profile_counts_bucketed: { sandbox: 1, reader: 0, full: 0 } },
    headers: { "CF-Connecting-IP": "203.0.113.9" },
  });
```

Add `"telemetry_report"` to the expected event `Set`, and add `"203.0.113"` to the list of strings that must not appear.

- [ ] **Step 7: Run tests**

Run: `npx vitest run test/telemetry-route.test.ts test/policy-matrix.test.ts test/app.test.ts test/metrics-sweep.test.ts && npm run typecheck`
Expected: PASS. The matrix test "has a row for every policy rule, and no others" passes with the new row, and typecheck exits 0.

- [ ] **Step 8: Commit**

```bash
git add src/api/telemetry.ts src/policy.ts src/api/router.ts test/telemetry-route.test.ts test/policy-matrix.test.ts test/metrics-sweep.test.ts
git commit -m "feat: public telemetry route: strict shape, hashed-IP and global daily limits

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 17: Opt-in telemetry from self-hosted deployments

**Files:**
- Create: `src/telemetry.ts`, `test/telemetry-send.test.ts`
- Modify: `src/index.ts` (`scheduled`), `wrangler.jsonc` (crons), `README.md`

- [ ] **Step 1: Write the failing test**

Create `test/telemetry-send.test.ts`:

```ts
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { parseReport } from "../src/api/telemetry";
import { DEFAULT_TELEMETRY_URL, TELEMETRY_CRON, buildReport, sendTelemetry } from "../src/telemetry";
import { VERSION } from "../src/version";
import { call, signup } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const recorder = (status = 202) => {
  const sent: { url: string; body: string }[] = [];
  const fetcher = (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body) });
    return new Response("{}", { status });
  }) as typeof fetch;
  return { sent, fetcher };
};

it("is off by default, and the weekly cron then sends nothing", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  expect(await sendTelemetry(env)).toBe("off");
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController({ cron: TELEMETRY_CRON }), env, ctx);
  await waitOnExecutionContext(ctx);
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("when on, sends bucketed counts only, to the default endpoint", async () => {
  const { agent_token } = await signup("self-host@example.com");
  for (let i = 0; i < 3; i++) await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } });
  const { sent, fetcher } = recorder();
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(await sendTelemetry({ ...env, TELEMETRY: "on" }, fetcher)).toBe("sent");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe(DEFAULT_TELEMETRY_URL);
  expect(JSON.parse(sent[0]!.body)).toEqual({ schema: 1, version: VERSION, inbox_count_bucket: 10, profile_counts_bucketed: { sandbox: 1, reader: 0, full: 0 } });
  for (const s of ["@", "acme", "self-host", "shellmail.test", "ibx_", "own_", "tok_"]) expect(sent[0]!.body).not.toContain(s);
});

it("uses TELEMETRY_URL when set, and never throws when the endpoint is down", async () => {
  const { sent, fetcher } = recorder(503);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await sendTelemetry({ ...env, TELEMETRY: "on", TELEMETRY_URL: "https://telemetry.example/in" }, fetcher)).toBe("failed");
  expect(sent[0]!.url).toBe("https://telemetry.example/in");
  const down = (async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
  expect(await sendTelemetry({ ...env, TELEMETRY: "on" }, down)).toBe("failed");
});

it("builds a report the hosted route accepts", async () => {
  const report = await buildReport(env.DB);
  expect(parseReport(JSON.stringify(report))).toEqual(report);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run test/telemetry-send.test.ts`
Expected: FAIL, "Failed to load url ../src/telemetry".

- [ ] **Step 3: Write `src/telemetry.ts`**

```ts
// src/telemetry.ts
// Opt-in telemetry for self-hosted deployments: off unless TELEMETRY is "on". Once a week it sends the
// version and bucketed counts of live inboxes and tokens per profile. Never an address, domain, id or content.
import type { Env } from "./env";
import { nowIso } from "./lib/time";
import { COUNT_BUCKETS, bucket } from "./metrics";
import { VERSION } from "./version";

export const TELEMETRY_CRON = "41 3 * * 1"; // Mondays 03:41 UTC; also in wrangler.jsonc
export const DEFAULT_TELEMETRY_URL = "https://shellmail.ai/v2/telemetry";

export async function buildReport(db: D1Database) {
  const [inboxes, tokens] = await db.batch([
    db.prepare("SELECT COUNT(*) AS n FROM inboxes WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").bind(nowIso()),
    db.prepare("SELECT profile, COUNT(*) AS n FROM tokens WHERE revoked_at IS NULL GROUP BY profile"),
  ]);
  const rows = tokens!.results as { profile: string; n: number }[];
  const tokensOn = (profile: string) => bucket(rows.find((r) => r.profile === profile)?.n ?? 0, COUNT_BUCKETS);
  return {
    schema: 1 as const,
    version: VERSION,
    inbox_count_bucket: bucket((inboxes!.results[0] as { n: number }).n, COUNT_BUCKETS),
    profile_counts_bucketed: { sandbox: tokensOn("sandbox"), reader: tokensOn("reader"), full: tokensOn("full") },
  };
}

export async function sendTelemetry(env: Env, fetcher: typeof fetch = (input, init) => fetch(input, init)): Promise<"off" | "sent" | "failed"> {
  if (env.TELEMETRY !== "on") return "off";
  try {
    const res = await fetcher(env.TELEMETRY_URL || DEFAULT_TELEMETRY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(await buildReport(env.DB)),
      signal: AbortSignal.timeout(10_000),
    });
    console.log("telemetry_sent", JSON.stringify({ status: res.status }));
    return res.ok ? "sent" : "failed";
  } catch (error) {
    console.warn("telemetry_failed", JSON.stringify({ error: error instanceof Error ? error.name : typeof error }));
    return "failed";
  }
}
```

- [ ] **Step 4: Dispatch the weekly cron**

In `src/index.ts`, add `import { TELEMETRY_CRON, sendTelemetry } from "./telemetry";` and change `scheduled` in `handler` to:

```ts
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(controller.cron === TELEMETRY_CRON ? sendTelemetry(env) : runRetention(env));
  },
```

In `wrangler.jsonc`, change both `"triggers"` (top level and `env.staging`) to:

```jsonc
  "triggers": { "crons": ["17 * * * *", "41 3 * * 1"] },
```

The hosted service leaves `TELEMETRY` unset, so its weekly run does nothing.

- [ ] **Step 5: Add the README sections**

Append to `README.md`:

```markdown
## Client header

Clients identify themselves with `ShellMail-Client: <channel>/<version>`, where the channel is one of
`clawhub-skill`, `mcp`, `cli` or `sdk` (for example `ShellMail-Client: mcp/2.0.1`). The service keeps only
the channel, to count signups, first inboxes and first codes per channel. It never keeps the version or
any other text. Requests without the header still work.

## Telemetry (self-hosted, opt-in)

A self-hosted ShellMail sends nothing anywhere unless you turn telemetry on. To help the project learn how
ShellMail is used, set `TELEMETRY` to `on` (for example `"vars": { "TELEMETRY": "on" }` in `wrangler.jsonc`).
Once a week, on the Monday cron, your Worker then sends this to `https://shellmail.ai/v2/telemetry`
(or to `TELEMETRY_URL`, if you set it):

    {"schema": 1, "version": "2.0.0", "inbox_count_bucket": 10, "profile_counts_bucketed": {"sandbox": 10, "reader": 0, "full": 0}}

Counts are rounded up to 0, 1, 10, 100, 1,000, 10,000 or 100,000. Nothing else is sent: no addresses,
domains, ids, email content, or anything about your owners or agents.

The receiving end checks this exact shape and keeps only the counts and the version. To rate-limit, it keeps
a salted hash of your Worker's outgoing IP that changes daily, for 25 hours, and never the IP itself. Many
Workers share outgoing IPs, so the totals the project sees are directional, not exact. Remove the setting
to stop.

The hosted service also counts its own usage (signups, inboxes, mail received, `wait_for_code` results,
client channels) in Workers Analytics Engine, using fixed categories only, never content. A self-hosted copy
records the same counters into your own Cloudflare account if the `METRICS` binding is present, and nothing
if you remove it.
```

- [ ] **Step 6: Run the whole suite**

Run: `npm test && npm run typecheck && npm run test:scripts`
Expected: PASS, 0 failed; typecheck exits 0; `# fail 0`.

- [ ] **Step 7: Commit**

```bash
git add src/telemetry.ts src/index.ts wrangler.jsonc README.md test/telemetry-send.test.ts
git commit -m "feat: opt-in weekly telemetry for self-hosted deployments

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 18: Spec update (Observability)

**Files:**
- Modify: `docs/superpowers/specs/2026-12-25-shellmail-v2-design.md`

- [ ] **Step 1: Amend section 12, item 7**

Replace `7. Production canary every hour: create inbox, send test mail, fetch the code, alert on failure.` with:

```markdown
7. Production canary on a schedule set by its email quota: create an inbox, send mail with a fresh code, fetch it with `wait_for_code`, page after two failed checks in a row or a missed run. See section 16.
```

- [ ] **Step 2: Add phase 1.5 to section 14**

After `1. Inbound, Policy, owner onboarding, Sandbox API, Audit`, add:

```markdown
1.5. Analytics and monitoring (section 16)
```

- [ ] **Step 3: Append section 16**

At the end of the file:

```markdown
## 16. Observability

Rule: nothing from an email, and no address, domain, id, code or IP, is recorded in a metric, log line, error report or telemetry report.

**Product counters.** `track(env, event, dims)` (`src/metrics.ts`) writes to Workers Analytics Engine through an optional `METRICS` binding; without it nothing is recorded. Event names, dimension values and numeric values come from one closed list (enums, booleans, small fixed buckets, bounded counts), checked by TypeScript and again at runtime; a point with any other value is dropped. Writes are synchronous and never throw; lookups a hook needs run after the response. Events:

| Event | Dimensions |
|---|---|
| `owner_signup` | intended_use (codes, reading, sending, unset), client |
| `owner_code_email` | purpose (signup, recover), result (sent, failed, misconfigured) |
| `inbox_created` | anchored, keep, synthetic, client |
| `first_inbox` | client (an owner's first inbox ever) |
| `email_received` | outcome (stored, deferred, store_failed, rejected_unknown_address, rejected_too_large, rejected_inbox_full), verified, unparsed, flagged, synthetic |
| `forgery_caught` | reason (spoofed_anchor, other_site_code, unverified_code); a heuristic for spotting spikes |
| `wait_for_code` | outcome (code, link, ignored_other_domain, ignored_unverified, no_code_found, timeout, unreadable), seconds waited bucket, receipt-to-fetch latency bucket, synthetic |
| `first_code` | client (an owner's first successful `wait_for_code` within audit retention) |
| `retention_run` | had_failures; counts purged and deleted |
| `telemetry_report` | version (known or other), bucketed inbox and per-profile token counts |

`synthetic` marks traffic from the canary's owner, so it is left out of usage numbers. `client` comes from the `ShellMail-Client: <channel>/<version>` header that clients send: one of clawhub-skill, mcp, cli, sdk, other (unrecognised) or none (no header); the version is never recorded.

**Weekly readout.** `scripts/metrics-summary.mjs` queries the Analytics Engine SQL API and D1 (aggregate profile counts) and prints signups by intended use, inboxes, mail per day, `wait_for_code` success rate and median latency, forgeries caught (with a spike marker), retention, canary results, a signup → first inbox → first code funnel by client channel, and the share of active tokens on the default profile.

**Canary.** A separate Worker (`canary/`) uses only the public API, with its own owner and agent token, and sends from a separate email account and sending subdomain (`canary.shellmail.ai`) so it never uses the signup email quota. Production ("fresh") creates an inbox, sends a random 6-digit code, calls `wait_for_code` with `from_domain=shellmail.ai`, checks the code and deletes the inbox. Its cadence is set by that account's daily limit: every 30 minutes on a free plan. Staging ("fixed") runs hourly against one persistent inbox with an exact Email Routing rule, reading past the last seen email and checking that `wait_for_code` returns the new code; the inbox is rotated by hand every 60 days (inboxes are capped at 2,000 messages). A failed check is retried once; two failures in a row ping the heartbeat's failure URL, and a missed run pages after the heartbeat's grace period. The canary logs only pass or fail, the failing step, the latency and the attempts.

**Error reports.** `@sentry/cloudflare` wraps every entry point and is off unless `SENTRY_DSN` is set. An allowlist keeps only the error type, a message scrubbed of secrets, URLs, addresses, ids and long numbers, stack frames, the request method and path and the transaction name with ids replaced by `:id`, release and environment: never headers (Authorization), cookies, bodies, query strings, user or IP. ApiErrors (expected refusals) and inbox deferrals are not reported. Resend send failures are reported by name so a broken signup pages.

**Alerts.** `docs/alerts.md`: canary failing (two failed checks, or a missed run), `/health` down, error-rate spike, Resend failures, and spend near a limit page; `wait_for_code` success below baseline and forgery spikes are weekly readout checks.

**Self-host telemetry.** Off by default. With `TELEMETRY=on` a self-hosted Worker sends `{schema, version, inbox_count_bucket, profile_counts_bucketed}` once a week to `TELEMETRY_URL` (default the hosted `POST /v2/telemetry`). The hosted route is public, accepts exactly that shape with bucketed counts, and records it as a counter only. It rate-limits per sender by a salted, daily-rotating hash of the IP (never the IP) and globally per day; because Workers share egress IPs, its numbers are directional.
```

- [ ] **Step 4: Commit**

```bash
git add docs/superpowers/specs/2026-12-25-shellmail-v2-design.md
git commit -m "docs(spec): observability section; canary cadence; phase 1.5

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Done when

- `npm test`, `npm run typecheck` and `npm run test:scripts` pass.
- `test/metrics-sweep.test.ts` passes: every hook (telemetry included) fires, every value is in the vocabulary, and nothing from the mail, no id and no IP is recorded.
- `test/sentry.test.ts` passes:
  - a captured event has no Authorization header, cookie, body, id or query string;
  - two concurrent failing requests through the real Worker each produce exactly one event.
- `POST /v2/telemetry` has a policy rule and a matrix row, and `rate_events` never holds a raw IP.
- Both dry runs succeed: `npx wrangler deploy --env staging --dry-run` and `npx wrangler deploy -c canary/wrangler.jsonc --env staging --dry-run`.
- After Aaron's setup (`docs/monitoring-setup.md`):
  - the staging canary heartbeat is "Up";
  - a forced failure (for example, revoking the canary token) opens a Better Stack incident within one run;
  - the readout prints a week of staging numbers;
  - inbound CPU with Sentry on has been measured.

---

## Open decisions for the controller

1. **Fixed inbox filling up (needs a yes).** Chosen: run the staging canary hourly (24 to 48 emails a day, 41 to 83 days to the 2,000 cap) and rotate the fixed inbox by hand every 60 days (`docs/monitoring-setup.md`, "Rotating the fixed inbox"). Why:
   - Staging fixed mode lasts only until v2 owns Email Routing, so this probably means one rotation, if any.
   - A "clear messages" endpoint would add API surface for a temporary need, and the canary would need the owner key, which can mint tokens.
   - Per-message delete and keep-inbox eviction belong to phase 2 (see `docs/follow-ups.md`).
   - If the rotation is forgotten, the failure is loud (the canary fails at `wait`), not silent.
2. **Canary email account.** The plan has Aaron create a second Resend account with the sending subdomain `canary.shellmail.ai`. The production cadence is every 30 minutes while that account is on the free plan (100 emails a day; at most 96 with retries), and every 10 minutes only on a paid plan. Confirm you're happy with a second account. The alternative is a paid plan on the existing one.
3. **"Twice in a row" now happens inside one run.** The canary retries a failed check after 60 seconds and pings `/fail` only if both attempts fail. A missed run pages after period + grace (staging 60/75 min, production 30/35 min). So a real outage pages within one run, about 5 minutes after it starts. Say if you'd rather page only after two consecutive runs, which would need state (KV) in the canary.
4. **`wait_for_code` outcome vocabulary.** The brief listed code, ignored_other_domain, ignored_unverified, timeout and unreadable. The plan adds `link` (a 200 with only a link) and `no_code_found` (the 422), because both are real responses. It defines `unreadable` as "a 504 while the inbox holds mail that could not be parsed", because `wait_for_code` skips such mail without a response of its own. Latency runs from ShellMail's receipt of the mail; send-to-fetch latency comes from the canary logs.
5. **Client attribution details.**
   - `none` (no header) is kept apart from `other` (an unrecognised header).
   - "First code" comes from the audit log, so it means "first within audit retention" (90 days by default, owner-configurable).
   - First inbox and first code are recorded under the channel of the request that produced them, which can differ from the signup channel.
   - The funnel is directional.
   - The clients must send the header (phase 4); until then everything is `none`.
6. **`synthetic` and `CANARY_OWNER_ID`** were added beyond the brief, so canary traffic doesn't swamp real usage while there are few users. The flag is a boolean computed in the Worker, and the id itself is never recorded.
7. **Canary logs include the failing step name and the attempt count** besides pass/fail and latency. This makes an alert actionable without other logs. Drop them if "only pass/fail and latency" is strict.
8. **Forgery counting is a heuristic at receipt.** `spoofed_anchor` also counts real senders that pass only SPF, since DMARC is never trusted with Cloudflare's header shape. `other_site_code` counts any mail from another site that carries a code or link. The precise measure of attacks stopped is the `wait_for_code` ignored_* outcomes.
9. **Rules 5 and 6 (success below baseline, forgery spike) don't page** in this phase. Analytics Engine has no alerting, so they're weekly readout checks. Automating them (a scheduled check Worker plus a second heartbeat) is a small follow-up.
10. **Telemetry limits are directional.**
    - Self-hosted Workers share Cloudflare egress IPs, so the per-sender limit is 200 a day (keyed by a salted, daily-rotating IP hash), with a global cap of 5,000 a day. Confirm the numbers.
    - `TELEMETRY_IP_SALT` must be set on the hosted Worker; without it, hashes can be reversed over IPv4.
    - The default URL `https://shellmail.ai/v2/telemetry` reaches v1 (a 404) until cutover. That's harmless; the alternative is a dedicated `telemetry.shellmail.ai` route.
11. **Sentry.**
    - SDK 11 has no `sendDefaultPii` option. The plan uses `dataCollection` (asserting `userInfo: false`) plus the allowlist `beforeSend`.
    - Task 12 has an end-to-end concurrency test and a written fallback (capture on the client read at request entry), in case the SDK loses the request's client after an `await`.
    - `withSentry` also instruments the D1 and R2 bindings. Tracing is off, query data is off, and transactions are dropped.
    - Measure inbound CPU with Sentry on before recommending Workers Free to self-hosters (`docs/monitoring-setup.md`, section 2).
12. **Staging API URL for the canary** (Task 10, Step 2): the implementer needs the staging Worker's public URL.
13. **Deploys need your approval.** Task 12 changes the main Worker (Analytics Engine binding, Sentry, a second cron), and Task 10 adds a new Worker. The plan only dry-runs them; Aaron deploys (`docs/monitoring-setup.md`).
14. **`KNOWN_VERSIONS`** (`src/version.ts`) must gain each release's version, or telemetry records it as `other`.
15. **Analytics Engine for self-hosters.** The `METRICS` binding is in `wrangler.jsonc`, so a self-hosted deploy writes counters into the self-hoster's own account. Confirm Analytics Engine is available on their plan before recommending the Deploy button. If it isn't, the Deploy-to-Cloudflare template should leave the binding out (it's optional in code).
