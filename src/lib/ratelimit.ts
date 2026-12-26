// src/lib/ratelimit.ts
import { ApiError } from "./errors";
import { nowIso } from "./time";

export async function checkRate(db: D1Database, key: string, limit: number, windowMs: number): Promise<void> {
  const since = new Date(Date.now() - windowMs).toISOString();
  // Count and insert in one statement, so parallel requests cannot all slip under the limit.
  const res = await db
    .prepare("INSERT INTO rate_events (key, ts) SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM rate_events WHERE key = ?1 AND ts >= ?3) < ?4")
    .bind(key, nowIso(), since, limit)
    .run();
  if (!res.meta.changes) {
    const next = windowMs >= 24 * HOUR ? "Try again tomorrow." : `Wait up to ${Math.ceil(windowMs / 60_000)} minutes and try again.`;
    throw new ApiError(429, "rate_limited", "Too many requests.", next);
  }
}

export const HOUR = 3_600_000;
