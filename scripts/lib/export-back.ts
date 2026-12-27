// scripts/lib/export-back.ts
// For a rollback to v1 (docs/cutover-runbook.md): what migrated addresses received and sent in v2 after
// cutover, and what their users deleted, as statements for v1's database. Best effort and lossy by design
// (spec section 13): read flags, tokens reissued in v2 and everything v2-only are not carried back.
// One thing must not be lossy: a v1 token that v2 revoked, replaced, lowered or suspended still works in v1's
// database. Each one gets the disable_token statement and its address goes on the must-recover list, so a
// rollback never revives a token its owner meant to stop.
import { parseEmail } from "../../src/inbound/parse.ts";
import { stableId } from "../../src/lib/crypto.ts";
import { literal, type Param } from "./sql.ts";
import type { Mapping } from "./v1-rows.ts";

export interface V2Mail {
  id: string;
  address: string;
  from_address: string | null;
  from_name: string | null;
  subject: string | null;
  received_at: string;
  otp_code: string | null;
  otp_link: string | null;
  raw: ArrayBuffer | null; // the R2 object, when it was fetched
}

export interface V2Sent {
  id: string;
  address: string;
  to_address: string;
  subject: string;
  body_text: string | null;
  body_html: string | null;
  created_at: string;
  message_id_header: string;
}

// A migrated address's original token as v2 holds it now (EXPORT_QUERIES.v1_tokens).
export interface V2TokenState {
  address: string;
  revoked_at: string | null;
  v2_changed_at: string | null;
  send_suspended_at: string | null;
  profile: string | null; // null: the token row is gone
}

export interface ExportReport {
  tokens_disabled: number;
  mail: number;
  mail_without_body: number;
  sent: number;
  deletions: number;
  bodies_cut: number; // mail or sent mail whose HTML was left out, or text cut, to fit one statement
  skipped_templates: string[];
}

// D1 refuses statements over 100 KB; the rest of a statement is small, so a body is cut to fit under this.
const MAX_STATEMENT_BYTES = 90_000;
const utf8 = (s: string) => new TextEncoder().encode(s).byteLength;

// fill(), with the body made to fit one statement: first without the HTML, then with the text cut to the
// longest start that fits. `cut` says whether either happened.
function fitted(template: string, values: Record<string, Param>): { sql: string; cut: boolean } {
  let sql = fill(template, values);
  if (utf8(sql) <= MAX_STATEMENT_BYTES) return { sql, cut: false };
  const v: Record<string, Param> = { ...values, body_html: null };
  sql = fill(template, v);
  if (utf8(sql) <= MAX_STATEMENT_BYTES) return { sql, cut: true };
  const points = Array.from(typeof v.body_text === "string" ? v.body_text : "");
  let [lo, hi] = [0, points.length];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8(fill(template, { ...v, body_text: points.slice(0, mid).join("") })) <= MAX_STATEMENT_BYTES) lo = mid;
    else hi = mid - 1;
  }
  sql = fill(template, { ...v, body_text: v.body_text === null ? null : points.slice(0, lo).join("") });
  if (utf8(sql) > MAX_STATEMENT_BYTES) throw new Error("a mail_insert or sent_insert statement is over 100 KB even without a body");
  return { sql, cut: true };
}

// Fills :name parameters. Every name must be known, so a typo in a template fails here, not in v1's database.
export function fill(template: string, values: Record<string, Param>): string {
  const sql = template.replace(/:([a-z_][a-z0-9_]*)/gi, (_, name: string) => {
    if (!(name in values)) throw new Error(`unknown parameter :${name}`);
    return literal(values[name]!);
  });
  return `${sql.trim().replace(/;$/, "")};`;
}

// Changed in v2 in a way v1 cannot express: v1 must stop accepting it.
export const mustDisable = (t: V2TokenState) =>
  t.profile === null || t.revoked_at !== null || t.v2_changed_at !== null || t.send_suspended_at !== null || t.profile !== "full";

export async function buildExportBack(
  input: { mail: V2Mail[]; sent: V2Sent[]; deletions: { kind: string; ref: string }[]; tokens?: V2TokenState[] },
  templates: NonNullable<Mapping["export_back"]>,
): Promise<{ sql: string[]; mustRecover: string[]; report: ExportReport }> {
  const sql: string[] = [];
  const report: ExportReport = { tokens_disabled: 0, mail: 0, mail_without_body: 0, sent: 0, deletions: 0, bodies_cut: 0, skipped_templates: [] };
  const deleted = new Set(input.deletions.filter((d) => d.kind === "address").map((d) => d.ref));
  // An address deleted in v2 must not come back to life in v1, token and all: without delete_address there is
  // no statement that removes it, so refuse rather than leave its token working.
  if (deleted.size && !templates.delete_address) {
    throw new Error("mapping.export_back.delete_address is required: v2 deleted addresses that v1 would serve again");
  }
  // Addresses deleted in v2 go with delete_address below; every other changed token is disabled first.
  const mustRecover = (input.tokens ?? []).filter((t) => mustDisable(t) && !deleted.has(t.address)).map((t) => t.address);
  if (mustRecover.length && !templates.disable_token) {
    throw new Error("mapping.export_back.disable_token is required: v2 revoked or changed tokens that v1 would accept again");
  }
  for (const address of mustRecover) {
    sql.push(fill(templates.disable_token!, { address }));
    report.tokens_disabled++;
  }
  // Deletions next, before any best-effort insert: if one of those fails in v1, a deleted address is already
  // gone. Nothing is exported below for an address deleted here.
  for (const d of input.deletions) {
    const template = d.kind === "mail" ? templates.delete_mail : d.kind === "address" ? templates.delete_address : d.kind === "webhook" ? templates.delete_webhook : undefined;
    if (!template) {
      if (!report.skipped_templates.includes(`delete_${d.kind}`)) report.skipped_templates.push(`delete_${d.kind}`);
      continue;
    }
    sql.push(fill(template, d.kind === "mail" ? { v1_id: d.ref } : { address: d.ref }));
    report.deletions++;
  }
  const insert = (template: string, values: Record<string, Param>) => {
    const f = fitted(template, values);
    if (f.cut) report.bodies_cut++;
    sql.push(f.sql);
  };
  for (const m of input.mail) {
    if (deleted.has(m.address)) continue;
    let text: string | null = null;
    let html: string | null = null;
    if (m.raw) {
      try {
        const parsed = await parseEmail(m.raw);
        text = parsed.text;
        html = parsed.html;
      } catch {
        report.mail_without_body++;
      }
    } else {
      report.mail_without_body++;
    }
    insert(templates.mail_insert, {
      id: m.id, address: m.address, from_addr: m.from_address, from_name: m.from_name, subject: m.subject,
      body_text: text, body_html: html, received_at: m.received_at, otp_code: m.otp_code, otp_link: m.otp_link,
    });
    report.mail++;
  }
  if (input.sent.length && !templates.sent_insert) report.skipped_templates.push("sent_insert");
  for (const s of templates.sent_insert ? input.sent : []) {
    if (deleted.has(s.address)) continue;
    insert(templates.sent_insert!, {
      id: s.id, address: s.address, to_addr: s.to_address, subject: s.subject, body_text: s.body_text,
      body_html: s.body_html, sent_at: s.created_at, message_id: s.message_id_header,
    });
    report.sent++;
  }
  return { sql, mustRecover, report };
}

// Read-only queries over a local copy of v2's database. Bind the cutover time to each ? (lost: three times;
// deletions: none).
export const EXPORT_QUERIES = {
  mail:
    "SELECT m.id, i.address, m.from_address, m.from_name, m.subject, m.received_at, m.r2_key, " +
    "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL ORDER BY e.rank DESC LIMIT 1) AS otp_code, " +
    "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'link' AND e.ignored_reason IS NULL ORDER BY e.rank DESC LIMIT 1) AS otp_link " +
    "FROM messages m JOIN inboxes i ON i.id = m.inbox_id WHERE i.origin = 'v1' AND i.deleted_at IS NULL AND m.received_at >= ? " +
    "AND NOT EXISTS (SELECT 1 FROM v1_bodies b WHERE b.message_id = m.id) ORDER BY m.received_at",
  sent:
    "SELECT s.id, i.address, s.to_address, s.subject, s.body_text, s.body_html, s.created_at, s.message_id_header FROM sent_messages s " +
    "JOIN inboxes i ON i.id = s.inbox_id WHERE i.origin = 'v1' AND s.created_at >= ? AND s.status != 'failed' ORDER BY s.created_at",
  // Every tombstone, whatever its time: v1_deletions holds only what users deleted in v2, and one written
  // between a delta run and the cutover time must reach v1 too. Also every migrated address deleted another
  // way (DELETE /v2/owner/inboxes/:id writes no tombstone), or still being purged (expired, not yet marked
  // deleted: a migrated address never expires otherwise). Once each, oldest first.
  deletions:
    "SELECT kind, ref FROM (SELECT kind, ref, deleted_at FROM v1_deletions " +
    "UNION ALL SELECT 'address', address, COALESCE(deleted_at, expires_at) FROM inboxes WHERE origin = 'v1' AND (deleted_at IS NOT NULL OR expires_at IS NOT NULL)) " +
    "GROUP BY kind, ref ORDER BY MIN(deleted_at), kind, ref",
  // Every migrated address, deleted or not, for v1TokenPairs.
  v1_addresses: "SELECT address FROM inboxes WHERE origin = 'v1' ORDER BY address",
  // Bind: JSON [{"a": address, "t": migrated token id}] from v1TokenPairs.
  v1_tokens:
    "SELECT j.value ->> '$.a' AS address, t.revoked_at, t.v2_changed_at, t.send_suspended_at, t.profile " +
    "FROM json_each(?) j LEFT JOIN tokens t ON t.id = j.value ->> '$.t' ORDER BY 1",
  // Counts only, for the report: what a rollback cannot carry back.
  lost:
    "SELECT (SELECT COUNT(*) FROM audit_log WHERE action = 'v1.recover' AND ts >= ?) AS tokens_reissued_in_v2, " +
    "(SELECT COUNT(*) FROM owners WHERE created_at >= ? AND owner_key_hash NOT LIKE 'unset:%') AS v2_owners, " +
    "(SELECT COUNT(*) FROM inboxes WHERE origin = 'v2' AND created_at >= ?) AS v2_inboxes",
};

// The migration named each address's token stableId("tok", address) (scripts/lib/migrate.ts): those are the
// tokens v1 also holds.
export async function v1TokenPairs(addresses: string[]): Promise<string> {
  return JSON.stringify(await Promise.all(addresses.map(async (a) => ({ a, t: await stableId("tok", a) }))));
}
