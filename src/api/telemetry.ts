// src/api/telemetry.ts
// POST /v2/telemetry: weekly opt-in reports from self-hosted deployments (src/telemetry.ts sends them).
// Only the hosted service receives them: the route is a 404 unless TELEMETRY_RECEIVER is "on".
// Public and unauthenticated: it reads at most 512 bytes, accepts exactly one small shape of bucketed
// counts, and only a well-formed report counts toward the limits (global first, then per sender). Nothing
// is stored but the counter (src/metrics.ts) and, for rate limiting, a salted hash of the IP that changes
// daily (rate_events rows live 25 hours). Never the IP itself, never the body. Without TELEMETRY_IP_SALT
// the hash could be reversed, so there is no per-sender limit then, only the global one.
// Self-hosted Workers share Cloudflare egress IPs, so the per-sender limit is high and the counts directional.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import type { Env } from "../env";
import { sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { DAY, checkRate } from "../lib/ratelimit";
import { COUNT_BUCKETS, track } from "../metrics";
import { KNOWN_VERSIONS } from "../version";

export const PER_SENDER_PER_DAY = 200;
export const GLOBAL_PER_DAY = 2000;
const GLOBAL_KEY = "telemetry-all";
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
  if (new TextEncoder().encode(text).length > MAX_BYTES) return null;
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

// The rate-limit key for a sender: a salted hash of its IP that changes every UTC day. Null without a salt:
// an unsalted hash of an IPv4 address can be reversed, so none is stored.
export async function senderKey(env: Env, ip: string, at = new Date()): Promise<string | null> {
  if (!env.TELEMETRY_IP_SALT) return null;
  const day = at.toISOString().slice(0, 10);
  return `telemetry-ip:${(await sha256Hex(`${env.TELEMETRY_IP_SALT}|${day}|${ip}`)).slice(0, 32)}`;
}

// The body, or null past MAX_BYTES. Read as a stream, so a body without Content-Length is cut off too.
async function readLimited(req: Request): Promise<string | null> {
  if (Number(req.headers.get("Content-Length") ?? 0) > MAX_BYTES) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(all);
}

const rateLimited = () => new ApiError(429, "rate_limited", "Too many requests.", "Try again tomorrow.");

async function globalFull(db: D1Database): Promise<boolean> {
  const since = new Date(Date.now() - DAY).toISOString();
  const row = await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND ts >= ?").bind(GLOBAL_KEY, since).first<{ n: number }>();
  return (row?.n ?? 0) >= GLOBAL_PER_DAY;
}

const invalid = () =>
  new ApiError(400, "invalid_telemetry", "That is not a ShellMail telemetry report.", "Send exactly {schema, version, inbox_count_bucket, profile_counts_bucketed} as described in the README.");

const notFound = () => new ApiError(404, "not_found", "No such endpoint.", "See the ShellMail v2 API docs.");

export async function receiveTelemetry(c: Context<AppEnv>) {
  if (c.env.TELEMETRY_RECEIVER !== "on") throw notFound();
  // Malformed bodies touch no table: only a report that parses counts toward a limit.
  const text = await readLimited(c.req.raw).catch(() => null);
  const report = text === null ? null : parseReport(text);
  if (!report) throw invalid();
  // The global cap is checked before a sender's row is written, so a full day stores nothing more.
  if (await globalFull(c.env.DB)) throw rateLimited();
  const sender = await senderKey(c.env, c.req.header("CF-Connecting-IP") ?? "unknown");
  if (sender) await checkRate(c.env.DB, sender, PER_SENDER_PER_DAY, DAY);
  await checkRate(c.env.DB, GLOBAL_KEY, GLOBAL_PER_DAY, DAY);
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
