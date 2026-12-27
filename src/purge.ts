import type { Env } from "./env";
import { nowIso } from "./lib/time";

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

// Deletes an inbox's mail (sent mail is emptied, not deleted) and marks it deleted. Safe to run again. A failure is queued for retention.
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

  await env.DB.batch([
    env.DB.prepare("DELETE FROM extractions WHERE message_id IN (SELECT id FROM messages WHERE inbox_id = ?)").bind(inboxId),
    env.DB.prepare("DELETE FROM v1_bodies WHERE message_id IN (SELECT id FROM messages WHERE inbox_id = ?)").bind(inboxId),
    env.DB.prepare("DELETE FROM search_text WHERE message_id IN (SELECT id FROM messages WHERE inbox_id = ?)").bind(inboxId),
    // Sent mail loses its content but keeps its row: the daily send caps count rows, and a late bounce or
    // complaint is matched on provider_id. Retention deletes the row once it is old enough.
    env.DB
      .prepare("UPDATE sent_messages SET to_address = '', subject = '', body_text = NULL, body_html = NULL, in_reply_to = NULL, reply_to_email = NULL WHERE inbox_id = ?")
      .bind(inboxId),
    env.DB.prepare("DELETE FROM messages WHERE inbox_id = ?").bind(inboxId),
    env.DB.prepare("UPDATE inboxes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").bind(nowIso(), inboxId),
  ]);
}

// Deletes single messages (R2 object first, then rows). Used for v1's DELETE /api/mail/:id and message
// retention. Safe to run again; an R2 failure leaves the rows, so a later run finds the message again.
export async function purgeMessages(env: Env, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const list = JSON.stringify(ids);
  const { results } = await env.DB.prepare("SELECT r2_key FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND r2_key IS NOT NULL").bind(list).all<{ r2_key: string }>();
  if (results.length) await env.MAIL.delete(results.map((r) => r.r2_key));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM extractions WHERE message_id IN (SELECT value FROM json_each(?))").bind(list),
    env.DB.prepare("DELETE FROM v1_bodies WHERE message_id IN (SELECT value FROM json_each(?))").bind(list),
    env.DB.prepare("DELETE FROM search_text WHERE message_id IN (SELECT value FROM json_each(?))").bind(list),
    env.DB.prepare("DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))").bind(list),
  ]);
}
