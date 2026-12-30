import type { Env } from "./env";
import { nowIso } from "./lib/time";
import { countEndedInbox } from "./site-signal";

// Asks retention to purge this inbox (again). Binds: inbox, now.
export const QUEUE_PURGE =
  "INSERT INTO purge_queue (inbox_id, queued_at) VALUES (?1, ?2) ON CONFLICT(inbox_id) DO UPDATE SET queued_at = excluded.queued_at";

// Never throws: it runs where an earlier failure is already being handled.
export async function queuePurge(env: Env, inboxId: string): Promise<void> {
  try {
    await env.DB.prepare(QUEUE_PURGE).bind(inboxId, nowIso()).run();
  } catch (error) {
    console.error("purge_queue_failed", JSON.stringify({ inbox_id: inboxId, error: error instanceof Error ? error.name : typeof error }));
  }
}

// Deletes an inbox's mail and marks it deleted. Safe to run again. A failure is queued for retention.
export async function purgeInbox(env: Env, inboxId: string): Promise<void> {
  try {
    await purge(env, inboxId);
  } catch (error) {
    await queuePurge(env, inboxId);
    throw error;
  }
}

async function purge(env: Env, inboxId: string): Promise<void> {
  // Expire first, so no new mail is accepted. deleted_at is set last: if a step below fails,
  // retention (and a repeated DELETE) can still find the inbox and finish the job.
  const now = nowIso();
  await env.DB
    .prepare("UPDATE inboxes SET expires_at = ?1 WHERE id = ?2 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)")
    .bind(now, inboxId)
    .run();

  // By prefix, not by message rows: a killed handler can leave an object with no row.
  let cursor: string | undefined;
  do {
    const page = await env.MAIL.list({ prefix: `${inboxId}/`, cursor });
    if (page.objects.length) await env.MAIL.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  // Counted for its site (src/site-signal.ts) in the same transaction, before its messages go, and only once.
  await env.DB.batch([
    ...countEndedInbox(env, inboxId, now),
    env.DB.prepare("DELETE FROM extractions WHERE message_id IN (SELECT id FROM messages WHERE inbox_id = ?)").bind(inboxId),
    env.DB.prepare("DELETE FROM messages WHERE inbox_id = ?").bind(inboxId),
    env.DB.prepare("DELETE FROM code_retries WHERE inbox_id = ?").bind(inboxId),
    env.DB.prepare("UPDATE inboxes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").bind(nowIso(), inboxId),
  ]);
}
