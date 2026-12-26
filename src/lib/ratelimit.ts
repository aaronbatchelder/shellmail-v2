// src/lib/ratelimit.ts
import { ApiError } from "./errors";
import { nowIso } from "./time";

// Records one event and returns true if fewer than `limit` were recorded in the window; else records nothing.
export async function takeRate(db: D1Database, key: string, limit: number, windowMs: number): Promise<boolean> {
  const since = new Date(Date.now() - windowMs).toISOString();
  // Count and insert in one statement, so parallel requests cannot all slip under the limit.
  const res = await db
    .prepare("INSERT INTO rate_events (key, ts) SELECT ?1, ?2 WHERE (SELECT COUNT(*) FROM rate_events WHERE key = ?1 AND ts >= ?3) < ?4")
    .bind(key, nowIso(), since, limit)
    .run();
  return res.meta.changes > 0;
}

// Whether an event would be allowed now, without recording one.
export async function rateHasRoom(db: D1Database, key: string, limit: number, windowMs: number): Promise<boolean> {
  const since = new Date(Date.now() - windowMs).toISOString();
  const row = await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND ts >= ?").bind(key, since).first<{ n: number }>();
  return row!.n < limit;
}

// When the oldest event in the window leaves it, freeing a slot (null if the window is empty).
export async function rateFreesAt(db: D1Database, key: string, windowMs: number): Promise<number | null> {
  const since = new Date(Date.now() - windowMs).toISOString();
  const row = await db.prepare("SELECT MIN(ts) AS ts FROM rate_events WHERE key = ? AND ts >= ?").bind(key, since).first<{ ts: string | null }>();
  return row?.ts ? Date.parse(row.ts) + windowMs : null;
}

export async function checkRate(db: D1Database, key: string, limit: number, windowMs: number): Promise<void> {
  if (!(await takeRate(db, key, limit, windowMs))) {
    const next = windowMs >= 24 * HOUR ? "Try again tomorrow." : `Wait up to ${Math.ceil(windowMs / 60_000)} minutes and try again.`;
    throw new ApiError(429, "rate_limited", "Too many requests.", next);
  }
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
