// src/api/v1/threads.ts
// Conversations: received and sent mail grouped by thread id (see src/lib/threads.ts). Shapes: v1's
// openapi.json (ThreadSummary, Thread), direction "inbound" or "outbound".
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { THREAD_ID } from "../../lib/threads";
import { SUMMARY_COLUMNS, intParam, loadBody, mailboxOf, type SummaryRow } from "./mailbox";
import type { SentRow } from "./send";

// Every message of the mailbox with a thread, received and sent; `thread` limits it to one thread (?2).
// Binds: inbox (?1).
const conversation = (thread = false) =>
  "WITH u AS (SELECT thread_id, id, received_at AS ts, subject, from_address AS from_addr, from_name, (SELECT address FROM inboxes WHERE id = ?1) AS to_addr, 'inbound' AS direction, " +
  `(read_at IS NULL) AS unread, rowid AS seq FROM messages WHERE inbox_id = ?1 AND ${thread ? "thread_id = ?2" : "thread_id IS NOT NULL"} ` +
  "UNION ALL SELECT thread_id, id, created_at, subject, (SELECT address FROM inboxes WHERE id = ?1), NULL, to_address, 'outbound', 0, rowid FROM sent_messages " +
  `WHERE inbox_id = ?1 AND ${thread ? "thread_id = ?2" : "thread_id IS NOT NULL"} AND status != 'failed') `;

interface ThreadRow {
  thread_id: string;
  message_count: number;
  unread_count: number;
  last_message_at: string;
  subject: string | null;
  id: string;
  from_addr: string | null;
  from_name: string | null;
  to_addr: string | null;
  direction: string;
}

// One pass over the mailbox: window functions give each thread's count, unread count, first subject and
// newest message, so the cost does not grow with threads x messages.
export async function listThreads(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 20, 1, 100);
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const [rows, total] = await c.env.DB.batch([
    c.env.DB
      .prepare(
        conversation() +
          "SELECT thread_id, message_count, unread_count, ts AS last_message_at, first_subject, id, from_addr, from_name, to_addr, direction FROM (" +
          "SELECT u.*, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY ts DESC, seq DESC) AS rn, COUNT(*) OVER (PARTITION BY thread_id) AS message_count, " +
          "SUM(unread) OVER (PARTITION BY thread_id) AS unread_count, " +
          "FIRST_VALUE(subject) OVER (PARTITION BY thread_id ORDER BY ts, seq ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS first_subject FROM u" +
          ") WHERE rn = 1 ORDER BY last_message_at DESC, thread_id LIMIT ?2 OFFSET ?3",
      )
      .bind(box.inboxId, limit, offset),
    c.env.DB.prepare(conversation() + "SELECT COUNT(DISTINCT thread_id) AS n FROM u").bind(box.inboxId),
  ]);
  const threads = rows!.results as unknown as (ThreadRow & { first_subject: string | null })[];
  return c.json({
    threads: threads.map((t) => ({
      thread_id: t.thread_id,
      message_count: t.message_count,
      unread_count: t.unread_count,
      last_message_at: t.last_message_at,
      subject: t.first_subject ?? "",
      last_message: { id: t.id, from_addr: t.from_addr, from_name: t.from_name, to_addr: t.to_addr, direction: t.direction, received_at: t.last_message_at },
    })),
    count: (total!.results[0] as { n: number }).n,
  });
}

// Messages per page of a thread (the newest first page), and how many of them carry bodies: a thread an
// outsider can grow at will (References is theirs to set) costs a bounded amount to show.
export const THREAD_PAGE = 50;
export const THREAD_BODIES = 10;

export async function getThread(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const id = c.req.param("id")!;
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const notFound = new ApiError(404, "not_found", "No thread with that id in this mailbox.", "List threads with GET /api/mail/threads.");
  if (!THREAD_ID.test(id)) throw notFound;
  // The page, newest first (inbound before outbound at the same instant when oldest first, so reversed here).
  const [page, total] = await c.env.DB.batch([
    c.env.DB
      .prepare(conversation(true) + "SELECT id, direction FROM u ORDER BY ts DESC, direction = 'inbound', seq DESC LIMIT ?3 OFFSET ?4")
      .bind(box.inboxId, id, THREAD_PAGE, offset),
    c.env.DB.prepare(conversation(true) + "SELECT COUNT(*) AS n FROM u").bind(box.inboxId, id),
  ]);
  const order = (page!.results as { id: string; direction: string }[]).map((r) => r.id);
  const count = (total!.results[0] as { n: number }).n;
  if (!order.length) {
    if (count) return c.json({ thread_id: id, subject: "", messages: [], message_count: count, has_more: false });
    throw notFound;
  }
  const withBody = new Set(order.slice(0, THREAD_BODIES));
  const ids = JSON.stringify(order);
  const bodyIds = JSON.stringify([...withBody]);
  const [received, sent, copied, first] = await c.env.DB.batch([
    c.env.DB
      .prepare(`SELECT ${SUMMARY_COLUMNS}, m.r2_key, m.body_retained, m.message_id_header FROM messages m WHERE m.inbox_id = ?1 AND m.id IN (SELECT value FROM json_each(?2))`)
      .bind(box.inboxId, ids),
    c.env.DB
      .prepare(
        "SELECT id, to_address, subject, CASE WHEN id IN (SELECT value FROM json_each(?3)) THEN body_text END AS body_text, " +
          "CASE WHEN id IN (SELECT value FROM json_each(?3)) THEN body_html END AS body_html, message_id_header, created_at " +
          "FROM sent_messages WHERE inbox_id = ?1 AND id IN (SELECT value FROM json_each(?2))",
      )
      .bind(box.inboxId, ids, bodyIds),
    c.env.DB.prepare("SELECT message_id, body_text, body_html FROM v1_bodies WHERE message_id IN (SELECT value FROM json_each(?1))").bind(bodyIds),
    // The thread's subject: its oldest message with one.
    c.env.DB.prepare(conversation(true) + "SELECT subject FROM u WHERE subject IS NOT NULL AND subject != '' ORDER BY ts, seq LIMIT 1").bind(box.inboxId, id),
  ]);
  type Received = SummaryRow & { r2_key: string | null; body_retained: number; message_id_header: string | null };
  const copiedBy = new Map((copied!.results as { message_id: string; body_text: string | null; body_html: string | null }[]).map((b) => [b.message_id, b]));
  const byId = new Map<string, Record<string, unknown>>();
  await Promise.all(
    (received!.results as Received[]).map(async (m) => {
      const want = withBody.has(m.id);
      const v1Body = copiedBy.get(m.id);
      // v1 copies were loaded above; only mail v2 received is read from R2.
      const body = !want ? null : v1Body ? { text: v1Body.body_text, html: v1Body.body_html } : await loadBody(c, m, { v1Copy: false });
      byId.set(m.id, {
        id: m.id,
        from_addr: m.from_address,
        from_name: m.from_name,
        to_addr: box.address,
        subject: m.subject ?? "",
        body_text: body?.text ?? null,
        body_html: body?.html ?? null,
        ...(want ? {} : { body_omitted: true }),
        direction: "inbound" as const,
        received_at: m.received_at,
        is_read: m.read_at !== null,
        message_id: m.message_id_header,
        sender_verified: m.sender_verified === 1,
      });
    }),
  );
  for (const s of sent!.results as Pick<SentRow, "id" | "to_address" | "subject" | "body_text" | "body_html" | "message_id_header" | "created_at">[]) {
    const want = withBody.has(s.id);
    byId.set(s.id, {
      id: s.id,
      from_addr: box.address,
      from_name: null,
      to_addr: s.to_address,
      subject: s.subject,
      body_text: s.body_text,
      body_html: s.body_html,
      ...(want ? {} : { body_omitted: true }),
      direction: "outbound" as const,
      received_at: s.created_at,
      is_read: true,
      message_id: s.message_id_header,
    });
  }
  const messages = order.map((m) => byId.get(m)).filter((m) => m !== undefined).reverse();
  const subject = (first!.results[0] as { subject: string } | undefined)?.subject ?? "";
  return c.json({ thread_id: id, subject, messages, message_count: count, has_more: offset + order.length < count });
}
