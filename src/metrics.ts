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

// The no-signup first run (POST /v2/start), step by step. "expired_unapproved": a session that reached 72 h
// without approval, counted once (by poll or by retention).
export const FUNNEL_STEPS = [
  "start_created",
  "demo_issued",
  "demo_code_sent",
  "demo_code_returned",
  "link_sent",
  "approved",
  "denied",
  "expired_unapproved",
] as const;

export const EVENTS = {
  owner_signup: { intended_use: ["codes", "reading", "sending", "unset"], client: CLIENTS },
  owner_code_email: { purpose: ["signup", "recover", "link", "notice"], result: ["sent", "failed", "misconfigured"] },
  inbox_created: { anchored: BOOL, keep: BOOL, synthetic: BOOL, client: CLIENTS },
  first_inbox: { client: CLIENTS },
  // create_inbox refused by a per-owner cap (the owner's inboxes for one site in the window, or its live inboxes),
  // or because the site opted out of ShellMail (src/optout.ts). Never which site.
  inbox_refused: { reason: ["site_cap", "live_cap", "site_opted_out"], anchored: BOOL, synthetic: BOOL, client: CLIENTS },
  // POST /v2/optout: an opt-out recorded, already there, a well-known file that did not pass, or an unusable domain.
  site_optout: { result: ["recorded", "already", "not_verified", "invalid"] },
  email_received: {
    outcome: ["stored", "deferred", "store_failed", "rejected_unknown_address", "rejected_too_large", "rejected_inbox_full", "rejected_sender"],
    verified: BOOL,
    unparsed: BOOL,
    flagged: BOOL,
    synthetic: BOOL,
  },
  forgery_caught: { reason: ["spoofed_anchor", "other_site_code", "unverified_code"] },
  wait_for_code: {
    outcome: ["code", "link", "ignored_other_domain", "ignored_unverified", "no_code_found", "held_for_owner", "arrived_unrequested", "timeout", "unreadable"],
    waited_s: WAIT_BUCKETS,
    latency_s: [...LATENCY_BUCKETS, "na"],
    synthetic: BOOL,
  },
  first_code: { client: CLIENTS },
  retention_run: { had_failures: BOOL },
  start_funnel: { step: FUNNEL_STEPS, client: CLIENTS },
  // The /go pages: unknown codes or links past the global hourly cap (someone is guessing).
  go_abuse: { kind: ["miss_flood"] },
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
export const MAX_COUNT = 1_000_000;

// Numeric values, written as double2, double3, ...: bucket bounds or counts only.
export const VALUES = {
  wait_for_code: { waited_s: WAIT_BUCKETS, latency_s: [...LATENCY_BUCKETS, -1] },
  retention_run: { inboxes_purged: COUNT, inboxes_failed: COUNT, codes_deleted: COUNT, rate_events_deleted: COUNT, audit_deleted: COUNT, owner_links_cut: COUNT },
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

// A value that is not a number (NaN) also lands in the last bucket: callers that can get one must check first.
// A count made to fit the vocabulary: a non-negative integer, at most MAX_COUNT.
export const clampCount = (n: number): number => (Number.isFinite(n) ? Math.min(MAX_COUNT, Math.max(0, Math.floor(n))) : 0);

export function bucket<const B extends readonly number[]>(value: number, bounds: B): B[number] {
  for (const b of bounds) if (value <= b) return b;
  return bounds[bounds.length - 1]! as B[number];
}

// Whether anything can be recorded. A hook that needs a D1 lookup checks this first, so a deployment
// without the binding never pays for metrics.
export const metricsEnabled = (env: Env): boolean => Boolean(env.METRICS);

// Traffic from the canary's owner, kept apart so it doesn't count as usage.
export const isSynthetic = (env: Env, ownerId: string | null | undefined): boolean =>
  Boolean(env.CANARY_OWNER_ID) && ownerId === env.CANARY_OWNER_ID;
