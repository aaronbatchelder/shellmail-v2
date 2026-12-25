// Hourly cleanup. Each run is bounded; anything left over is picked up by the next one.
// Safe to run again at any point. Logs carry ids, error names and counts only.
import type { Env } from "./env";
import { nowIso } from "./lib/time";
import { purgeInbox } from "./purge";
import { DEFAULT_SETTINGS, readSettings } from "./settings";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// The longest rate limit window is a day, so rows must live at least that long.
const RATE_EVENT_MAX_AGE = 25 * HOUR;
const BUDGET_MS = 20_000;
// A purge is about 4 D1 queries, and one invocation gets 1,000.
const MAX_INBOXES = 200;
const OWNER_PAGE = 200;
const AUDIT_BATCH = 5000;

export interface RetentionSummary {
  inboxes_purged: number;
  codes_deleted: number;
  rate_events_deleted: number;
  audit_deleted: number;
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

async function deleted(stmt: D1PreparedStatement): Promise<number> {
  return (await stmt.run()).meta.changes;
}

// Deletes one batch at a time until nothing matches or time runs out.
async function deleteAudit(db: D1Database, where: string, args: unknown[], deadline: number, summary: RetentionSummary): Promise<void> {
  const stmt = db.prepare(`DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE ${where} LIMIT ${AUDIT_BATCH})`).bind(...args);
  let n = AUDIT_BATCH;
  while (n === AUDIT_BATCH && Date.now() < deadline) {
    n = await deleted(stmt);
    summary.audit_deleted += n;
  }
}

const cutoff = (days: number) => new Date(Date.now() - days * DAY).toISOString();

// Each owner sets how long their audit log is kept. Owners are read a page at a time,
// and those in a page with the same setting share one delete.
async function pruneAudit(db: D1Database, deadline: number, summary: RetentionSummary): Promise<void> {
  await deleteAudit(db, "owner_id IS NULL AND ts < ?", [cutoff(DEFAULT_SETTINGS.audit_retention_days)], deadline, summary);
  let after = "";
  while (Date.now() < deadline) {
    const page = await db
      .prepare("SELECT id, settings_json FROM owners WHERE id > ? ORDER BY id LIMIT ?")
      .bind(after, OWNER_PAGE)
      .all<{ id: string; settings_json: string | null }>();
    const byDays = new Map<number, string[]>();
    for (const o of page.results) {
      const days = readSettings(o.settings_json).audit_retention_days;
      byDays.set(days, [...(byDays.get(days) ?? []), o.id]);
    }
    for (const [days, ids] of byDays) {
      await deleteAudit(db, "owner_id IN (SELECT value FROM json_each(?)) AND ts < ?", [JSON.stringify(ids), cutoff(days)], deadline, summary);
    }
    if (page.results.length < OWNER_PAGE) return;
    after = page.results.at(-1)!.id;
  }
}

// Expired inboxes, plus deleted ones that still hold mail because a late purge failed.
// Random order, so inboxes that keep failing can't hold back the others run after run.
async function purgeInboxes(env: Env, max: number, deadline: number, summary: RetentionSummary): Promise<void> {
  const due = await env.DB
    .prepare(
      "SELECT id FROM (" +
        "SELECT id FROM inboxes WHERE deleted_at IS NULL AND expires_at <= ? " +
        "UNION SELECT i.id FROM inboxes i JOIN messages m ON m.inbox_id = i.id WHERE i.deleted_at IS NOT NULL" +
        ") ORDER BY random() LIMIT ?",
    )
    .bind(nowIso(), max)
    .all<{ id: string }>();
  for (const { id } of due.results) {
    if (Date.now() >= deadline) return;
    try {
      await purgeInbox(env, id);
      summary.inboxes_purged++;
    } catch (error) {
      console.error("retention_purge_failed", JSON.stringify({ inbox_id: id, error: errorName(error) }));
    }
  }
}

export async function runRetention(env: Env, { budgetMs = BUDGET_MS, maxInboxes = MAX_INBOXES } = {}): Promise<RetentionSummary> {
  const start = Date.now();
  const summary: RetentionSummary = { inboxes_purged: 0, codes_deleted: 0, rate_events_deleted: 0, audit_deleted: 0 };
  // One failing step must not stop the others.
  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      console.error("retention_step_failed", JSON.stringify({ step: name, error: errorName(error) }));
    }
  };

  await step("owner_codes", async () => {
    summary.codes_deleted = await deleted(env.DB.prepare("DELETE FROM owner_codes WHERE expires_at <= ?").bind(nowIso()));
  });
  await step("rate_events", async () => {
    const before = new Date(Date.now() - RATE_EVENT_MAX_AGE).toISOString();
    summary.rate_events_deleted = await deleted(env.DB.prepare("DELETE FROM rate_events WHERE ts < ?").bind(before));
  });
  // Audit goes before the purges, which can use up the query allowance, but gets only a quarter of the time.
  await step("audit", () => pruneAudit(env.DB, start + budgetMs / 4, summary));
  await step("inboxes", () => purgeInboxes(env, maxInboxes, start + budgetMs, summary));

  console.log("retention_run", JSON.stringify(summary));
  return summary;
}
