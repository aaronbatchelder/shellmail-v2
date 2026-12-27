// src/api/v1/mail.ts
// v1 mailbox paths: list, read, mark read or archived, delete, search. Shapes follow v1's openapi.json and llms.txt.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { nowIso } from "../../lib/time";
import { purgeMessages } from "../../purge";
import { SUMMARY_COLUMNS, intParam, loadBody, loadSummary, mailboxOf, v1Summary, type SummaryRow } from "./mailbox";

const truthy = (v: string | undefined) => v === "true" || v === "1";

export async function listMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 50, 1, 100);
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const unread = truthy(c.req.query("unread"));
  const archived = truthy(c.req.query("archived"));
  const filter = `m.inbox_id = ?1 ${unread ? "AND m.read_at IS NULL" : ""} AND m.archived_at IS ${archived ? "NOT NULL" : "NULL"}`;
  const [rows, counts] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE ${filter} ORDER BY m.received_at DESC, m.rowid DESC LIMIT ?2 OFFSET ?3`).bind(box.inboxId, limit, offset),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE inbox_id = ? AND read_at IS NULL AND archived_at IS NULL").bind(box.inboxId),
  ]);
  return c.json({
    address: box.address,
    unread_count: (counts!.results[0] as { n: number }).n,
    emails: (rows!.results as SummaryRow[]).map((m) => v1Summary(m, box.ttlDays)),
  });
}

export async function readMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const m = await loadSummary(c, box, c.req.param("id")!);
  const body = await loadBody(c, m);
  c.set("auditTarget", m.id);
  return c.json({
    ...v1Summary(m, box.ttlDays),
    to_addr: box.address,
    body_text: body?.text ?? null,
    body_html: body?.html ?? null,
    message_id: m.message_id_header,
    in_reply_to: m.in_reply_to,
    ...(body ? {} : { body_unavailable: true }),
  });
}

export async function updateMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const m = await loadSummary(c, box, c.req.param("id")!);
  const body = await readBody(c);
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [field, column] of [["is_read", "read_at"], ["is_archived", "archived_at"]] as const) {
    const v = body[field];
    if (v === undefined) continue;
    if (typeof v !== "boolean") throw new ApiError(400, "invalid_field", `${field} must be true or false.`, `Send {"${field}": true}.`, { field });
    sets.push(`${column} = ?`);
    binds.push(v ? nowIso() : null);
  }
  if (!sets.length) throw new ApiError(400, "nothing_to_update", "Send is_read or is_archived.", 'Send {"is_read": true} or {"is_archived": true}.');
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE id = ? AND inbox_id = ?`).bind(...binds, m.id, box.inboxId),
    // A message copied from v1: the migration's delta run must not undo this (scripts/lib/migrate.ts).
    c.env.DB.prepare("UPDATE v1_bodies SET v2_changed_at = ? WHERE message_id = ?").bind(nowIso(), m.id),
  ]);
  const after = await loadSummary(c, box, m.id);
  c.set("auditTarget", m.id);
  return c.json({ ok: true, id: m.id, is_read: after.read_at !== null, is_archived: after.archived_at !== null });
}

export async function deleteMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const m = await loadSummary(c, box, c.req.param("id")!);
  if (box.origin === "v1") {
    // A message copied from v1 is recorded, so that a rollback does not bring it back.
    await c.env.DB
      .prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) SELECT 'mail', v1_id, ? FROM v1_bodies WHERE message_id = ?")
      .bind(nowIso(), m.id)
      .run();
  }
  await purgeMessages(c.env, [m.id]);
  c.set("auditTarget", m.id);
  return c.json({ ok: true, id: m.id, deleted: true });
}

// `from` matches the sender's domain and its subdomains, or a whole address when it has an @. The sender is
// not checked: this is the Full profile. Each result says whether its sender was verified.
// SQL for messages m, binding ?A (address or null) and ?B (LIKE-escaped domain or null).
export function fromFilter(raw: string | undefined): { sql: (a: number, b: number) => string; binds: [string | null, string | null] } {
  const f = raw?.trim().toLowerCase() ?? "";
  const address = f.includes("@") ? f : null;
  const domain = f && !address ? f.replace(/[!%_]/g, "!$&") : null;
  return {
    sql: (a, b) =>
      `(?${a} IS NULL OR lower(m.from_address) = ?${a}) AND ` +
      `(?${b} IS NULL OR lower(m.from_address) LIKE '%@' || ?${b} ESCAPE '!' OR lower(m.from_address) LIKE '%.' || ?${b} ESCAPE '!')`,
    binds: [address, domain],
  };
}

const HAS_CODE = "EXISTS (SELECT 1 FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL)";

export async function searchMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 20, 1, 100);
  const q = c.req.query("q")?.trim().toLowerCase() ?? "";
  const hasOtp = truthy(c.req.query("has_otp"));
  const from = fromFilter(c.req.query("from"));
  // Subject, sender and body (search_text: what a reader sees, capped at 20,000 characters).
  const rows = await c.env.DB
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE m.inbox_id = ?1 ` +
        "AND (?2 = '' OR instr(lower(coalesce(m.subject, '')), ?2) > 0 OR instr(lower(coalesce(m.from_address, '')), ?2) > 0 OR instr(lower(coalesce(m.from_name, '')), ?2) > 0 " +
        "OR EXISTS (SELECT 1 FROM search_text st WHERE st.message_id = m.id AND instr(st.body, ?2) > 0)) " +
        `AND (?3 = 0 OR ${HAS_CODE}) AND ${from.sql(4, 5)} ` +
        "ORDER BY m.received_at DESC, m.rowid DESC LIMIT ?6",
    )
    .bind(box.inboxId, q, hasOtp ? 1 : 0, ...from.binds, limit)
    .all<SummaryRow>();
  return c.json({ count: rows.results.length, emails: rows.results.map((m) => v1Summary(m, box.ttlDays)) });
}
