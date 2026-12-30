// src/site-signal.ts — a lightweight sign that a site refuses ShellMail addresses: its inboxes end without any
// mail from it. Counted per site and UTC day in site_mail_outcomes (migration 0018) when an inbox is first purged,
// whether it expired or was deleted. Counts only; nothing about the inbox, its owner or its address is kept.
// Read by POST /v2/inboxes, which adds a `warning` to its answer once a site's recent share is high. Nothing
// else shows it.
import type { Env } from "./env";
import { DAY } from "./lib/ratelimit";

// SITE_NO_MAIL_MIN_INBOXES: distinct owners whose inboxes for the site ended in the window before any warning
// (default 10), so one person's inboxes alone never raise it.
// SITE_NO_MAIL_PERCENT: the share of those that got no mail from the site at which the warning shows (default 80).
// SITE_NO_MAIL_WINDOW_DAYS: how many UTC days, today included, are summed (default 7, at most 30).
export interface NoMailThresholds {
  minInboxes: number;
  percent: number;
  windowDays: number;
}

// Retention deletes rows older than this many days, so the window can never be longer than what is kept.
export const SITE_OUTCOME_KEEP_DAYS = 31;
const MAX_WINDOW_DAYS = 30;
// How far back an owner's earlier inbox for the site keeps it from counting as another owner: the longest window.
const OWNER_LOOKBACK_DAYS = MAX_WINDOW_DAYS;

function intVar(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw?.trim() || NaN);
  return Number.isInteger(n) && n >= min ? Math.min(n, max) : fallback;
}

export function noMailThresholds(env: Pick<Env, "SITE_NO_MAIL_MIN_INBOXES" | "SITE_NO_MAIL_PERCENT" | "SITE_NO_MAIL_WINDOW_DAYS">): NoMailThresholds {
  return {
    minInboxes: intVar(env.SITE_NO_MAIL_MIN_INBOXES, 10, 1, 1_000_000),
    percent: intVar(env.SITE_NO_MAIL_PERCENT, 80, 1, 100),
    windowDays: intVar(env.SITE_NO_MAIL_WINDOW_DAYS, 7, 1, MAX_WINDOW_DAYS),
  };
}

// The statements purge() runs, in its final batch and before the inbox's messages are deleted, to count the inbox
// once. Only anchored inboxes on DOMAIN of a verified owner count: not any_sender ones, demo inboxes, the canary's,
// unclaimed or blocked owners'. "Mail from the site": any stored message whose sender's registrable domain is the
// inbox's site, verified or not. An inbox already deleted is never counted: one purged before migration 0018 has
// no site_outcome_at, but its mail is gone, so it would read as no mail (purge() sets deleted_at after this).
// `owners` counts distinct owners without storing any: the inbox adds 1 only if none of its owner's other inboxes
// for the site was counted in the last OWNER_LOOKBACK_DAYS, read from the inboxes table (owner_id and site_key,
// which it already keeps). Summed over any window of at most that many days it is a lower bound on the distinct
// owners, so one person can add at most 1. Binds: inbox id, now, the canary owner id (or null), "@" + DOMAIN,
// the lookback cutoff.
export function countEndedInbox(env: Env, inboxId: string, now: string): D1PreparedStatement[] {
  const suffix = `@${env.DOMAIN.toLowerCase()}`;
  const lookback = new Date(Date.parse(now) - OWNER_LOOKBACK_DAYS * DAY).toISOString();
  return [
    env.DB.prepare(
      "INSERT INTO site_mail_outcomes (site, day, ended, no_mail, owners) " +
        "SELECT i.site_key, substr(?2, 1, 10), 1, " +
        "CASE WHEN EXISTS (SELECT 1 FROM messages m WHERE m.inbox_id = i.id AND m.sender_site = i.site_key) THEN 0 ELSE 1 END, " +
        "CASE WHEN EXISTS (SELECT 1 FROM inboxes j WHERE j.owner_id = i.owner_id AND j.site_key = i.site_key AND j.id <> i.id " +
        "AND j.any_sender = 0 AND j.site_outcome_at >= ?5) THEN 0 ELSE 1 END " +
        "FROM inboxes i JOIN owners o ON o.id = i.owner_id " +
        "WHERE i.id = ?1 AND i.deleted_at IS NULL AND i.site_outcome_at IS NULL AND i.site_key IS NOT NULL AND i.any_sender = 0 AND o.tier = 'verified' " +
        "AND i.owner_id IS NOT ?3 AND substr(i.address, -length(?4)) = ?4 " +
        "ON CONFLICT (site, day) DO UPDATE SET ended = ended + excluded.ended, no_mail = no_mail + excluded.no_mail, owners = owners + excluded.owners",
    ).bind(inboxId, now, env.CANARY_OWNER_ID || null, suffix, lookback),
    env.DB.prepare("UPDATE inboxes SET site_outcome_at = ?2 WHERE id = ?1 AND site_outcome_at IS NULL").bind(inboxId, now),
  ];
}

// The warning for a new inbox on `site`, or null when the site's recent counts are below the thresholds.
export async function noMailWarning(env: Env, site: string): Promise<string | null> {
  const t = noMailThresholds(env);
  const from = new Date(Date.now() - (t.windowDays - 1) * DAY).toISOString().slice(0, 10);
  const row = await env.DB
    .prepare(
      "SELECT COALESCE(SUM(ended), 0) AS ended, COALESCE(SUM(no_mail), 0) AS no_mail, COALESCE(SUM(owners), 0) AS owners " +
        "FROM site_mail_outcomes WHERE site = ? AND day >= ?",
    )
    .bind(site, from)
    .first<{ ended: number; no_mail: number; owners: number }>();
  if (!row || row.owners < t.minInboxes || row.no_mail * 100 < t.percent * row.ended) return null;
  return (
    `Most recent ShellMail inboxes for ${site} got no mail from it at all: this site may be refusing ShellMail addresses. ` +
    "Try it, but if no code arrives, ask your human to sign up with their own email address or one on their own domain instead."
  );
}

// Retention: per-site counts past what any window reads.
export const DELETE_OLD_OUTCOMES = "DELETE FROM site_mail_outcomes WHERE day < ?";
export const outcomeCutoff = () => new Date(Date.now() - SITE_OUTCOME_KEEP_DAYS * DAY).toISOString().slice(0, 10);
