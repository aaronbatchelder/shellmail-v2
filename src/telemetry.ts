// src/telemetry.ts
// Opt-in telemetry for self-hosted deployments: off unless TELEMETRY is "on". Once a week it sends the
// version and bucketed counts of live inboxes and tokens per profile. Never an address, domain, id or content.
import type { Env } from "./env";
import { nowIso } from "./lib/time";
import { COUNT_BUCKETS, bucket } from "./metrics";
import { VERSION } from "./version";

export const TELEMETRY_CRON = "41 3 * * MON"; // Mondays 03:41 UTC; also in wrangler.jsonc. A name: Cloudflare counts 1 as Sunday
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
