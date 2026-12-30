// Hourly cleanup. Each run is bounded; anything left over is picked up by the next one.
// Safe to run again at any point. Logs carry ids, error names and counts only.
import type { Env } from "./env";
import { DAY, HOUR } from "./lib/ratelimit";
import { nowIso } from "./lib/time";
import { clampCount, track, type Values } from "./metrics";
import { purgeInbox } from "./purge";
import { inboxCaps } from "./api/inboxes";
import { funnel } from "./api/start";
import { APPROVED_SESSION_KEEP_MS } from "./start";
import { report, type RetentionStep } from "./sentry";
import { readSettings } from "./settings";
import { DELETE_OLD_OUTCOMES, outcomeCutoff } from "./site-signal";

// The longest rate limit window is a day, so rows must live at least that long.
const RATE_EVENT_MAX_AGE = 25 * HOUR;
const BUDGET_MS = 20_000;
// A purge is about 4 D1 queries, and one invocation gets 1,000.
const MAX_INBOXES = 200;
const OWNER_PAGE = 200;
const AUDIT_BATCH = 5000;
// Small enough to leave room for inbox purges on Workers Free (50 D1 queries per run).
const AUDIT_QUERIES = 15;
// R2 or D1 is probably down: stop, and try again next run.
const MAX_FAILURES_IN_A_ROW = 5;

export interface RetentionSummary {
  inboxes_purged: number;
  inboxes_failed: number;
  codes_deleted: number;
  rate_events_deleted: number;
  audit_deleted: number;
  owner_links_cut: number;
  // Logged, not recorded as values (retentionValues picks only the fields in VALUES.retention_run).
  unclaimed_purged: number;
  sessions_deleted: number;
}

// The values recorded for a run, picked by name, so a field added to RetentionSummary later can't make the
// point fall outside the vocabulary and be dropped. To record a new field, append it to VALUES.retention_run too.
// Counts past the vocabulary's limit are clamped to it, so a huge run is still recorded.
export function retentionValues(s: RetentionSummary): Values<"retention_run"> {
  return {
    inboxes_purged: clampCount(s.inboxes_purged),
    inboxes_failed: clampCount(s.inboxes_failed),
    codes_deleted: clampCount(s.codes_deleted),
    rate_events_deleted: clampCount(s.rate_events_deleted),
    audit_deleted: clampCount(s.audit_deleted),
    owner_links_cut: clampCount(s.owner_links_cut),
  };
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

async function deleted(stmt: D1PreparedStatement): Promise<number> {
  return (await stmt.run()).meta.changes;
}

const cutoff = (days: number) => new Date(Date.now() - days * DAY).toISOString();

// An owner's audit retention in days, or null if their stored settings can't be read.
// Nothing is deleted on a guess: a bad value could otherwise wipe the whole log.
function retentionDays(json: string | null): number | null {
  try {
    const days = readSettings(json).audit_retention_days;
    return Number.isInteger(days) && days > 0 && days <= 3650 ? days : null;
  } catch {
    return null;
  }
}

// Each owner sets how long their audit log is kept. Owners are read a page at a time,
// and those in a page with the same setting share one delete. The walk starts at a random
// owner and wraps around, so a run that is cut short doesn't always leave out the same ones.
async function pruneAudit(db: D1Database, maxQueries: number, deadline: number, summary: RetentionSummary): Promise<void> {
  let queries = 0;
  const allowed = () => queries < maxQueries && Date.now() < deadline && ++queries > 0;

  // Deletes one batch at a time until nothing matches.
  const prune = async (where: string, ...args: unknown[]) => {
    const stmt = db.prepare(`DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE ${where} LIMIT ${AUDIT_BATCH})`).bind(...args);
    let n = AUDIT_BATCH;
    while (n === AUDIT_BATCH && allowed()) {
      n = await deleted(stmt);
      summary.audit_deleted += n;
    }
  };

  if (!allowed()) return;
  const start = await db.prepare("SELECT id FROM owners ORDER BY random() LIMIT 1").first<string>("id");
  if (start === null) return;

  // After the starting point to the end, then from the beginning up to and including it.
  for (const [from, to] of [[start, "\u{10FFFF}"], ["", start]] as const) {
    let after: string = from;
    while (allowed()) {
      const page = await db
        .prepare("SELECT id, settings_json FROM owners WHERE id > ? AND id <= ? ORDER BY id LIMIT ?")
        .bind(after, to, OWNER_PAGE)
        .all<{ id: string; settings_json: string | null }>();
      const byDays = new Map<number, string[]>();
      for (const o of page.results) {
        const days = retentionDays(o.settings_json);
        if (days === null) console.error("retention_bad_settings", JSON.stringify({ owner_id: o.id }));
        else byDays.set(days, [...(byDays.get(days) ?? []), o.id]);
      }
      for (const [days, ids] of byDays) {
        await prune("owner_id IN (SELECT value FROM json_each(?)) AND ts < ?", JSON.stringify(ids), cutoff(days));
      }
      if (page.results.length < OWNER_PAGE) break;
      after = page.results.at(-1)!.id;
    }
  }
}

function inboxLimit(value: string | undefined): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_INBOXES) : MAX_INBOXES;
}

// Expired inboxes, plus queued ones where an earlier purge may have left mail behind.
// Random order, so inboxes that keep failing can't hold back the others run after run.
async function purgeInboxes(env: Env, deadline: number, summary: RetentionSummary): Promise<void> {
  const now = nowIso();
  // A live inbox is queued when only the check for late mail failed. It has nothing to purge. Tidying only: one
  // can be queued at any moment, so the SELECT below checks liveness itself.
  await env.DB
    .prepare(
      "DELETE FROM purge_queue WHERE EXISTS (SELECT 1 FROM inboxes i WHERE i.id = purge_queue.inbox_id " +
        "AND i.deleted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > ?))",
    )
    .bind(now)
    .run();
  const due = await env.DB
    .prepare(
      "SELECT id, MAX(queued_at) AS queued_at FROM (" +
        "SELECT id, NULL AS queued_at FROM inboxes WHERE deleted_at IS NULL AND expires_at <= ?1 " +
        "UNION ALL " +
        // CROSS JOIN reads the queue first: deleted inboxes pile up forever.
        "SELECT q.inbox_id, q.queued_at FROM purge_queue q CROSS JOIN inboxes i ON i.id = q.inbox_id " +
        "WHERE i.deleted_at IS NOT NULL OR i.expires_at <= ?1" +
        ") GROUP BY id ORDER BY random() LIMIT ?2",
    )
    .bind(now, inboxLimit(env.RETENTION_MAX_INBOXES))
    .all<{ id: string; queued_at: string | null }>();
  let failuresInARow = 0;
  for (const { id, queued_at } of due.results) {
    if (Date.now() >= deadline || failuresInARow >= MAX_FAILURES_IN_A_ROW) return;
    try {
      await purgeInbox(env, id);
      // Only the entry this run saw: one queued again meanwhile stays for the next run.
      if (queued_at !== null) await env.DB.prepare("DELETE FROM purge_queue WHERE inbox_id = ? AND queued_at = ?").bind(id, queued_at).run();
      summary.inboxes_purged++;
      failuresInARow = 0;
    } catch (error) {
      summary.inboxes_failed++;
      failuresInARow++;
      console.error("retention_purge_failed", JSON.stringify({ inbox_id: id, error: errorName(error) }));
    }
  }
}

// Unclaimed owners (POST /v2/start) past their 72 h, or denied: their inboxes are purged, then the owner and
// everything that names it are deleted. Every delete is guarded by the owner still being unclaimed and
// expired, so an owner approved in between keeps all of it.
const MAX_UNCLAIMED = 100;
const UNCLAIMED_DUE = "EXISTS (SELECT 1 FROM owners WHERE id = ?1 AND tier = 'unclaimed' AND unclaimed_expires_at <= ?2)";
const OWNER_INBOXES = "SELECT id FROM inboxes WHERE owner_id = ?1";

async function purgeUnclaimed(env: Env, deadline: number, summary: RetentionSummary): Promise<void> {
  const now = nowIso();
  const due = await env.DB
    .prepare(
      "SELECT id FROM owners WHERE tier = 'unclaimed' AND unclaimed_expires_at <= ? AND EXISTS (SELECT 1 FROM inboxes i WHERE i.owner_id = owners.id) " +
        "ORDER BY random() LIMIT ?",
    )
    .bind(now, Math.min(MAX_UNCLAIMED, inboxLimit(env.RETENTION_MAX_INBOXES)))
    .all<{ id: string }>();
  let failuresInARow = 0;
  for (const { id } of due.results) {
    if (Date.now() >= deadline || failuresInARow >= MAX_FAILURES_IN_A_ROW) return;
    try {
      const inboxes = await env.DB.prepare("SELECT id FROM inboxes WHERE owner_id = ? AND deleted_at IS NULL").bind(id).all<{ id: string }>();
      for (const inbox of inboxes.results) await purgeInbox(env, inbox.id);
      const pending = await env.DB.prepare("SELECT client FROM start_sessions WHERE owner_id = ? AND status = 'pending'").bind(id).all<{ client: string | null }>();
      const db = env.DB;
      const results = await db.batch([
        db.prepare(`DELETE FROM owner_codes WHERE purpose = 'link' AND session_id IN (SELECT id FROM start_sessions WHERE owner_id = ?1) AND ${UNCLAIMED_DUE}`).bind(id, now),
        db.prepare(`DELETE FROM start_sessions WHERE owner_id = ?1 AND ${UNCLAIMED_DUE}`).bind(id, now),
        db.prepare(`DELETE FROM audit_log WHERE owner_id = ?1 AND ${UNCLAIMED_DUE}`).bind(id, now),
        db.prepare(`DELETE FROM purge_queue WHERE inbox_id IN (${OWNER_INBOXES}) AND ${UNCLAIMED_DUE}`).bind(id, now),
        // Purged above; these catch mail that arrived since, so the rows below can go.
        db.prepare(`DELETE FROM extractions WHERE message_id IN (SELECT id FROM messages WHERE inbox_id IN (${OWNER_INBOXES})) AND ${UNCLAIMED_DUE}`).bind(id, now),
        db.prepare(`DELETE FROM messages WHERE inbox_id IN (${OWNER_INBOXES}) AND ${UNCLAIMED_DUE}`).bind(id, now),
        db.prepare(`DELETE FROM inboxes WHERE owner_id = ?1 AND ${UNCLAIMED_DUE}`).bind(id, now),
        db.prepare(`DELETE FROM tokens WHERE owner_id = ?1 AND ${UNCLAIMED_DUE}`).bind(id, now),
        db.prepare("DELETE FROM owners WHERE id = ?1 AND tier = 'unclaimed' AND unclaimed_expires_at <= ?2").bind(id, now),
      ]);
      if (results.at(-1)!.meta.changes) {
        summary.unclaimed_purged++;
        summary.sessions_deleted += results[1]!.meta.changes;
        for (const s of pending.results) funnel(env, "expired_unapproved", s.client);
      }
      failuresInARow = 0;
    } catch (error) {
      failuresInARow++;
      console.error("retention_unclaimed_failed", JSON.stringify({ owner_id: id, error: errorName(error) }));
    }
  }
}

// Unclaimed owners that never had an inbox (no demo): nothing to purge in R2, so they go in bulk, in a fixed
// number of statements, far more per run than those with inboxes.
const MAX_UNCLAIMED_BULK = 1000;
const BULK_DUE =
  "SELECT id FROM owners WHERE id IN (SELECT value FROM json_each(?1)) AND tier = 'unclaimed' AND unclaimed_expires_at <= ?2 " +
  "AND NOT EXISTS (SELECT 1 FROM inboxes i WHERE i.owner_id = owners.id)";

async function purgeUnclaimedBulk(env: Env, summary: RetentionSummary): Promise<void> {
  const now = nowIso();
  const db = env.DB;
  const due = await db
    .prepare(
      "SELECT id FROM owners WHERE tier = 'unclaimed' AND unclaimed_expires_at <= ? AND NOT EXISTS (SELECT 1 FROM inboxes i WHERE i.owner_id = owners.id) LIMIT ?",
    )
    .bind(now, MAX_UNCLAIMED_BULK)
    .all<{ id: string }>();
  if (!due.results.length) return;
  const ids = JSON.stringify(due.results.map((r) => r.id));
  const [pending, , sessions, , , owners] = await db.batch([
    db.prepare(`SELECT client FROM start_sessions WHERE status = 'pending' AND owner_id IN (${BULK_DUE})`).bind(ids, now),
    db.prepare(`DELETE FROM owner_codes WHERE purpose = 'link' AND session_id IN (SELECT id FROM start_sessions WHERE owner_id IN (${BULK_DUE}))`).bind(ids, now),
    db.prepare(`DELETE FROM start_sessions WHERE owner_id IN (${BULK_DUE})`).bind(ids, now),
    db.prepare(`DELETE FROM audit_log WHERE owner_id IN (${BULK_DUE})`).bind(ids, now),
    db.prepare(`DELETE FROM tokens WHERE owner_id IN (${BULK_DUE})`).bind(ids, now),
    db.prepare(`DELETE FROM owners WHERE id IN (${BULK_DUE})`).bind(ids, now),
  ]);
  summary.unclaimed_purged += owners!.meta.changes;
  summary.sessions_deleted += sessions!.meta.changes;
  for (const s of pending!.results as { client: string | null }[]) funnel(env, "expired_unapproved", s.client);
}

// Sessions past their 72 h whose owner stays (approved ones, once APPROVED_SESSION_KEEP_MS has passed too),
// and any left over: they and their links go. Binds: now, the approval cutoff.
const SESSION_DUE = "expires_at <= ?1 AND (status != 'approved' OR approved_at IS NULL OR approved_at <= ?2)";

async function deleteSessions(env: Env, summary: RetentionSummary): Promise<void> {
  const now = nowIso();
  const cutoff = new Date(Date.now() - APPROVED_SESSION_KEEP_MS).toISOString();
  const db = env.DB;
  const [pending, , deletedSessions] = await db.batch([
    db.prepare("SELECT client FROM start_sessions WHERE expires_at <= ? AND status = 'pending'").bind(now),
    db.prepare(`DELETE FROM owner_codes WHERE purpose = 'link' AND session_id IN (SELECT id FROM start_sessions WHERE ${SESSION_DUE})`).bind(now, cutoff),
    db.prepare(`DELETE FROM start_sessions WHERE ${SESSION_DUE}`).bind(now, cutoff),
  ]);
  summary.sessions_deleted += deletedSessions!.meta.changes;
  for (const s of pending!.results as { client: string | null }[]) funnel(env, "expired_unapproved", s.client);
}

// Which owner made an inbox is kept for OWNER_LINK_RETENTION_DAYS after the inbox ends, so an abuse report about
// the address can be traced, then cut: the row stays, so the address is never handed out again (src/api/inboxes.ts),
// but owner_id moves to DETACHED_OWNER (migration 0017), which nobody is and nothing lists, and the fields that name
// the owner's tokens or the site it was for are cleared. Of its times only the day it was created and ended stay
// (created_at, expires_at and deleted_at at the start of their UTC day); when the agent last waited on it goes.
// The owner's own audit log still records that they created an inbox that day. Never sooner than the per-site cap
// looks back: that cap counts the owner's inboxes by site_key, deleted and expired ones included.
export const DETACHED_OWNER = "own_detached";
const DEFAULT_OWNER_LINK_DAYS = 90;
const MAX_OWNER_LINK_DAYS = 3650;
// Inboxes cut per run, in 3 queries: a few runs a day keep up with any steady rate, and the purges, which come
// after and can use up the run's D1 query allowance (50 on Workers Free), lose little.
const DETACH_BATCH = 500;

export function ownerLinkDays(env: Env): number {
  const n = Number(env.OWNER_LINK_RETENTION_DAYS?.trim() || NaN);
  const days = Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_OWNER_LINK_DAYS) : DEFAULT_OWNER_LINK_DAYS;
  return Math.max(days, inboxCaps(env).windowDays);
}

// COALESCE(expires_at, deleted_at) is when the inbox ended (deleting sets expires_at first, src/purge.ts); kept
// inboxes have neither until their token is revoked. Read off idx_inboxes_link_due, which cut inboxes leave.
const LINK_DUE = (n: number) => `owner_id <> '${DETACHED_OWNER}' AND COALESCE(expires_at, deleted_at) < ?${n}`;

// The owner's own audit rows name the inbox by id, and the id still leads to the address: the rows stay (the owner
// chose how long), without the id. Looked up by target on idx_audit_target (migration 0017), at most one seek per
// due inbox, whatever the owner's audit history holds; EXISTS keeps it to the inbox's own owner. Binds: ids, cutoff.
export const DETACH_AUDIT_SQL =
  "UPDATE audit_log SET target = NULL WHERE target IS NOT NULL AND target IN (SELECT value FROM json_each(?1)) " +
  `AND EXISTS (SELECT 1 FROM inboxes WHERE id = audit_log.target AND owner_id = audit_log.owner_id AND ${LINK_DUE(2)})`;

// The start of the UTC day of an ISO time in the column, in the same format; NULL stays NULL.
const toDay = (col: string) => `substr(${col}, 1, 10) || 'T00:00:00.000Z'`;

async function detachOwners(env: Env, summary: RetentionSummary): Promise<void> {
  const db = env.DB;
  const before = cutoff(ownerLinkDays(env));
  const due = await db.prepare(`SELECT id FROM inboxes WHERE ${LINK_DUE(1)} LIMIT ${DETACH_BATCH}`).bind(before).all<{ id: string }>();
  if (!due.results.length) return;
  const ids = JSON.stringify(due.results.map((r) => r.id));
  // One transaction, each statement checking again that the inbox is due and still linked. The audit rows go
  // first, while the inboxes still say whose they are.
  const [, cut] = await db.batch([
    db.prepare(DETACH_AUDIT_SQL).bind(ids, before),
    db
      .prepare(
        `UPDATE inboxes SET owner_id = '${DETACHED_OWNER}', for_domain = NULL, site_key = NULL, created_by_token = NULL, assigned_token = NULL, ` +
          `created_at = ${toDay("created_at")}, expires_at = ${toDay("expires_at")}, deleted_at = ${toDay("deleted_at")}, last_wait_at = NULL, site_outcome_at = NULL ` +
          `WHERE id IN (SELECT value FROM json_each(?1)) AND ${LINK_DUE(2)}`,
      )
      .bind(ids, before),
  ]);
  summary.owner_links_cut += cut!.meta.changes;
}

export async function runRetention(env: Env, { budgetMs = BUDGET_MS, auditQueries = AUDIT_QUERIES } = {}): Promise<RetentionSummary> {
  const start = Date.now();
  const summary: RetentionSummary = {
    inboxes_purged: 0,
    inboxes_failed: 0,
    codes_deleted: 0,
    rate_events_deleted: 0,
    audit_deleted: 0,
    owner_links_cut: 0,
    unclaimed_purged: 0,
    sessions_deleted: 0,
  };
  // One failing step must not stop the others.
  let stepFailed = false;
  const step = async (name: RetentionStep, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      stepFailed = true;
      console.error("retention_step_failed", JSON.stringify({ step: name, error: errorName(error) }));
      // The step name only: the error itself can carry ids.
      report.message("retention_step_failed", { step: name });
    }
  };

  await step("owner_codes", async () => {
    summary.codes_deleted = await deleted(env.DB.prepare("DELETE FROM owner_codes WHERE expires_at <= ?").bind(nowIso()));
  });
  await step("rate_events", async () => {
    const before = new Date(Date.now() - RATE_EVENT_MAX_AGE).toISOString();
    summary.rate_events_deleted = await deleted(env.DB.prepare("DELETE FROM rate_events WHERE ts < ?").bind(before));
  });
  // wait_for_code retry keys live 10 seconds; an hour leaves room for clock skew.
  await step("code_retries", async () => {
    await env.DB.prepare("DELETE FROM code_retries WHERE created_at < ?").bind(new Date(Date.now() - HOUR).toISOString()).run();
  });
  await step("site_outcomes", async () => {
    await env.DB.prepare(DELETE_OLD_OUTCOMES).bind(outcomeCutoff()).run();
  });
  // Audit goes before the purges, which can use up the query allowance, but gets only a quarter of the time.
  await step("audit", () => pruneAudit(env.DB, auditQueries, start + budgetMs / 4, summary));
  await step("unclaimed", async () => {
    await purgeUnclaimedBulk(env, summary);
    await purgeUnclaimed(env, start + budgetMs / 2, summary);
  });
  await step("start_sessions", () => deleteSessions(env, summary));
  // Before the purges, which can use up the time and query allowance: 3 queries.
  await step("owner_links", () => detachOwners(env, summary));
  await step("inboxes", () => purgeInboxes(env, start + budgetMs, summary));

  console.log("retention_run", JSON.stringify(summary));
  track(env, "retention_run", { had_failures: stepFailed || summary.inboxes_failed > 0 }, retentionValues(summary));
  return summary;
}
