// src/api/v1/threads.ts
// Conversations: received and sent mail grouped by thread id (see src/lib/threads.ts). Shapes: v1's
// openapi.json (ThreadSummary, Thread), direction "inbound" or "outbound".
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { THREAD_ID } from "../../lib/threads";
import { SUMMARY_COLUMNS, intParam, loadBody, mailboxOf, type SummaryRow } from "./mailbox";
import { SENT_COLUMNS, type SentRow } from "./send";

// Every message of the mailbox with a thread, received and sent. Binds: inbox.
const CONVERSATION =
  "WITH u AS (SELECT thread_id, id, received_at AS ts, subject, from_address AS from_addr, from_name, (SELECT address FROM inboxes WHERE id = ?1) AS to_addr, 'inbound' AS direction, " +
  "(read_at IS NULL) AS unread, rowid AS seq FROM messages WHERE inbox_id = ?1 AND thread_id IS NOT NULL " +
  "UNION ALL SELECT thread_id, id, created_at, subject, (SELECT address FROM inboxes WHERE id = ?1), NULL, to_address, 'outbound', 0, rowid FROM sent_messages " +
  "WHERE inbox_id = ?1 AND thread_id IS NOT NULL AND status != 'failed') ";

interface ThreadRow {
  thread_id: string;
  message_count: number;
  unread_count: number;
  last_message_at: string;
  subject: string | null;
  last_id: string;
}

export async function listThreads(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 20, 1, 100);
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const [rows, total] = await c.env.DB.batch([
    c.env.DB
      .prepare(
        CONVERSATION +
          "SELECT thread_id, COUNT(*) AS message_count, SUM(unread) AS unread_count, MAX(ts) AS last_message_at, " +
          "(SELECT u2.subject FROM u u2 WHERE u2.thread_id = u.thread_id ORDER BY u2.ts, u2.seq LIMIT 1) AS subject, " +
          "(SELECT u3.id FROM u u3 WHERE u3.thread_id = u.thread_id ORDER BY u3.ts DESC, u3.seq DESC LIMIT 1) AS last_id " +
          "FROM u GROUP BY thread_id ORDER BY last_message_at DESC LIMIT ?2 OFFSET ?3",
      )
      .bind(box.inboxId, limit, offset),
    c.env.DB.prepare(CONVERSATION + "SELECT COUNT(DISTINCT thread_id) AS n FROM u").bind(box.inboxId),
  ]);
  const threads = rows!.results as unknown as ThreadRow[];
  const ids = JSON.stringify(threads.map((t) => t.last_id));
  const last = threads.length
    ? ((
        await c.env.DB.prepare(CONVERSATION + "SELECT id, from_addr, from_name, to_addr, direction, ts AS received_at FROM u WHERE id IN (SELECT value FROM json_each(?2))").bind(box.inboxId, ids).all()
      ).results as { id: string }[])
    : [];
  const byId = new Map(last.map((m) => [m.id, m]));
  return c.json({
    threads: threads.map(({ last_id, ...t }) => ({ ...t, subject: t.subject ?? "", last_message: byId.get(last_id) ?? null })),
    count: (total!.results[0] as { n: number }).n,
  });
}

export async function getThread(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const id = c.req.param("id")!;
  const notFound = new ApiError(404, "not_found", "No thread with that id in this mailbox.", "List threads with GET /api/mail/threads.");
  if (!THREAD_ID.test(id)) throw notFound;
  const [received, sent] = await c.env.DB.batch([
    c.env.DB
      .prepare(`SELECT ${SUMMARY_COLUMNS}, m.r2_key, m.body_retained, m.message_id_header, m.rowid AS seq FROM messages m WHERE m.inbox_id = ? AND m.thread_id = ?`)
      .bind(box.inboxId, id),
    c.env.DB.prepare(`SELECT ${SENT_COLUMNS}, rowid AS seq FROM sent_messages WHERE inbox_id = ? AND thread_id = ? AND status != 'failed'`).bind(box.inboxId, id),
  ]);
  type Received = SummaryRow & { r2_key: string | null; body_retained: number; message_id_header: string | null; seq: number };
  const inbound = await Promise.all(
    (received!.results as Received[]).map(async (m) => {
      const body = await loadBody(c, m);
      return {
        at: m.received_at,
        seq: m.seq,
        id: m.id,
        from_addr: m.from_address,
        from_name: m.from_name,
        to_addr: box.address,
        subject: m.subject ?? "",
        body_text: body?.text ?? null,
        body_html: body?.html ?? null,
        direction: "inbound" as const,
        received_at: m.received_at,
        is_read: m.read_at !== null,
        message_id: m.message_id_header,
        sender_verified: m.sender_verified === 1,
      };
    }),
  );
  const outbound = (sent!.results as (SentRow & { seq: number })[]).map((s) => ({
    at: s.created_at,
    seq: s.seq,
    id: s.id,
    from_addr: box.address,
    from_name: null,
    to_addr: s.to_address,
    subject: s.subject,
    body_text: s.body_text,
    body_html: s.body_html,
    direction: "outbound" as const,
    received_at: s.created_at,
    is_read: true,
    message_id: s.message_id_header,
  }));
  const messages = [...inbound, ...outbound].sort((a, b) => a.at.localeCompare(b.at) || Number(a.direction === "outbound") - Number(b.direction === "outbound") || a.seq - b.seq);
  if (!messages.length) throw notFound;
  const subject = messages.find((m) => m.subject)?.subject ?? "";
  return c.json({ thread_id: id, subject, messages: messages.map(({ at: _at, seq: _seq, ...m }) => m), message_count: messages.length });
}
