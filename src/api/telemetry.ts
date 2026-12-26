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
