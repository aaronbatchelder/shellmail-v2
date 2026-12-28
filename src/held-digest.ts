// src/held-digest.ts — one email a day to an owner with new mail held for them (src/inbound/holds.ts): how
// many, from which sites, and how to read them. Never a code, link, subject or sender address. Runs after
// retention on the hourly cron, within its own daily cap (HELD_DIGEST_DAILY_CAP, at most a quarter of
// OWNER_MAIL_DAILY_CAP; src/api/owners.ts); when that is spent it stops and the rest are told on a later run.
import type { Env } from "./env";
import { heldDigestCap, spendDigestMail } from "./api/owners";
import { DAY } from "./lib/ratelimit";
import { nowIso } from "./lib/time";
import { getMailer, type Mailer } from "./mailer";
import { report } from "./sentry";

// Owners told per run, so one run stays within its query and time budget.
const MAX_OWNERS = 50;

interface Row {
  owner_id: string;
  email: string;
  digest_at: string | null;
  site: string | null;
  n: number;
}

// Verified held mail since the owner's last digest, for owners not told in the last day, counted per site.
// Unclaimed owners have no address to write to. Binds: a day ago, owner limit.
const DUE_SQL =
  "WITH due AS (SELECT o.id, o.email, o.held_digest_at FROM owners o WHERE o.tier = 'verified' " +
  "AND (o.held_digest_at IS NULL OR o.held_digest_at <= ?1) AND EXISTS (SELECT 1 FROM inboxes i JOIN messages m ON m.inbox_id = i.id " +
  "WHERE i.owner_id = o.id AND i.deleted_at IS NULL AND m.held_reason IS NOT NULL AND m.sender_verified = 1 AND m.received_at > COALESCE(o.held_digest_at, '')) " +
  "ORDER BY o.held_digest_at IS NOT NULL, o.held_digest_at LIMIT ?2) " +
  "SELECT due.id AS owner_id, due.email, due.held_digest_at AS digest_at, m.sender_site AS site, COUNT(*) AS n " +
  "FROM due JOIN inboxes i ON i.owner_id = due.id AND i.deleted_at IS NULL JOIN messages m ON m.inbox_id = i.id " +
  "WHERE m.held_reason IS NOT NULL AND m.sender_verified = 1 AND m.received_at > COALESCE(due.held_digest_at, '') " +
  "GROUP BY due.id, m.sender_site ORDER BY due.id, n DESC";

function digestMail(counts: { site: string | null; n: number }[]) {
  const total = counts.reduce((sum, c) => sum + c.n, 0);
  const lines = counts.map((c) => `- ${c.site ?? "unknown site"}: ${c.n}`).join("\n");
  return {
    subject: `ShellMail held ${total} email${total === 1 ? "" : "s"} for you`,
    text:
      `ShellMail held ${total} email${total === 1 ? "" : "s"} for you that your agent was not given. Each asks to approve a new ` +
      `device or sign-in, an app's access to an account, or a password or email change:\n\n${lines}\n\n` +
      "If you or your agent did not start these, do nothing: nobody got their codes or links. To read one, list your held mail " +
      "with your owner key (GET /v2/owner/inboxes on your ShellMail server; each inbox lists \"held\"), then download it with " +
      "GET /v2/emails/{email_id}/raw. Never give your owner key to an agent.\n\nYou get at most one of these a day.",
  };
}

export async function sendHeldDigests(env: Env): Promise<{ sent: number }> {
  let sent = 0;
  try {
    const cap = heldDigestCap(env);
    if (!cap) return { sent };
    const { results } = await env.DB.prepare(DUE_SQL).bind(new Date(Date.now() - DAY).toISOString(), Math.min(MAX_OWNERS, cap)).all<Row>();
    if (!results.length) return { sent };
    let mailer: Mailer;
    try {
      mailer = getMailer(env);
    } catch {
      return { sent }; // misconfigured: already reported by getMailer
    }
    const owners = new Map<string, { email: string; digestAt: string | null; counts: { site: string | null; n: number }[] }>();
    for (const r of results) {
      const o = owners.get(r.owner_id) ?? { email: r.email, digestAt: r.digest_at, counts: [] };
      o.counts.push({ site: r.site, n: r.n });
      owners.set(r.owner_id, o);
    }
    for (const [ownerId, o] of owners) {
      // Claimed before spending or sending, so overlapping runs spend and send once.
      const now = nowIso();
      const claim = await env.DB.prepare("UPDATE owners SET held_digest_at = ?1 WHERE id = ?2 AND held_digest_at IS ?3").bind(now, ownerId, o.digestAt).run();
      if (!claim.meta.changes) continue;
      const undo = () => env.DB.prepare("UPDATE owners SET held_digest_at = ?1 WHERE id = ?2 AND held_digest_at = ?3").bind(o.digestAt, ownerId, now).run();
      if (!(await spendDigestMail(env))) {
        await undo(); // the day's budget is spent: this owner and the rest wait for a later run
        break;
      }
      try {
        await mailer.send({ to: o.email, ...digestMail(o.counts) });
        sent++;
      } catch {
        await undo(); // not sent: a later run tries again
      }
    }
  } catch (error) {
    console.error("held_digest_failed", JSON.stringify({ error: error instanceof Error ? error.name : typeof error }));
    report.message("retention_step_failed", { step: "held_digest" });
  }
  console.log("held_digest_run", JSON.stringify({ sent }));
  return { sent };
}
