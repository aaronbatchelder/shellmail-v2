// scripts/lib/migrate.ts
// v1 rows -> v2 statements. Pure: no I/O, so it runs the same under Vitest and in scripts/migrate-v1.mjs.
// Every id is derived from v1's data, so running it again (the delta after cutover) adds what is new and
// refreshes what v1 changed, but never what users changed in v2 since (v2_changed_at, tombstones).
// A collision with data v2 made itself (an address or token hash already taken) is a hard failure: the
// statement aborts the run instead of being skipped. buildImport also returns read-only pre-checks that
// count such collisions before anything is applied.
import { hmacBase32, randomString, sha256Hex, stableId } from "../../src/lib/crypto.ts";
import { baseDomain, domainOf } from "../../src/lib/domains.ts";
import { ownerEmailProblem } from "../../src/lib/owner-email.ts";
import { threadIdOf } from "../../src/lib/threads.ts";
import { webhookUrlProblem } from "../../src/lib/webhook-url.ts";
import { PLAN_QUOTAS } from "../../src/outbound.ts";
import { chunks, stmt, type Stmt } from "./sql.ts";
import type { Mapping, V1Address, V1HeldName, V1Mail, V1Sent, V1Webhook } from "./v1-rows.ts";

export interface MigrateOptions {
  domain: string; // the v2 service domain; each address keeps its local part
  now: string;
  mailDays?: number; // mail older than this is not copied (v1 kept 7 days); default 7
  redact?: boolean; // for staging: no personal data, same shape and sizes
  // With redact: the secret every stand-in is an HMAC under (at least 32 characters). The same key gives the
  // same stand-ins, so a staging delta run matches the first; without it nobody can test a guess (a known
  // Message-ID, say) against the redacted data.
  redactKey?: string;
  reservedEmailDomains?: string; // the Worker's RESERVED_EMAIL_DOMAINS
  tryDomain?: string; // the Worker's TRY_DOMAIN (Stage A demo inboxes): ours, like domain
  namesOnly?: boolean; // only the reserved names (loaded before cutover)
}

export interface Report {
  // Addresses the import has statements for. Tokens actually created: this minus the pre-check's
  // unverified_joins (those wait for the owner's decision), which only the database can count.
  addresses: number;
  owners: number;
  plans: Record<string, number>;
  mail: number;
  sent: number;
  webhooks: number;
  reserved_names: number;
  chunked_bodies: number;
  skipped: Record<string, number>;
  // Migrated, but someone must act: counts only.
  notes: Record<string, number>;
}

export const V1_MESSAGE_TTL_DAYS = 7;
const LOCAL = /^[a-z0-9._-]{1,64}$/;
const TOKEN_FORMS = { plaintext: /^sm_\S{8,200}$/, sha256_hex: /^[0-9a-f]{64}$/ } as const;
const SEARCH_TEXT_CHARS = 20_000;
// Values per pre-check statement: keeps each well under D1's 100 KB statement limit.
const PRECHECK_BATCH = 500;

function isoOf(v: string | number | null | undefined): string | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  // Unix seconds or milliseconds; otherwise a date string.
  const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Replaces every character but whitespace, so redacted bodies keep their size and line structure.
const blank = (s: string | null) => (s === null ? null : Array.from(s, (ch) => (/\s/.test(ch) ? ch : "x")).join(""));
// Digits become 0 and letters X, so a redacted code keeps its length and shape and nothing else.
const redactCode = (code: string) => code.replace(/\d/g, "0").replace(/\p{L}/gu, "X");

// NUL cannot be stored in a rendered SQL literal (scripts/lib/sql.ts drops it), so it is dropped here,
// before any length is measured: a body cut into pieces must have the same length rendered as counted.
const noNul = <T extends object>(row: T): T =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "string" ? v.replace(/\0/g, "") : v])) as T;

// Statements that append `parts` to `column` of the row whose `key` is `id`, one piece each. Each piece applies
// only while the stored text has exactly the length before it (`length` to start), so a second run appends nothing.
function appends(table: string, key: string, id: string, column: string, parts: string[], length: number): Stmt[] {
  const out: Stmt[] = [];
  for (const part of parts) {
    out.push(stmt(`UPDATE ${table} SET ${column} = ${column} || ? WHERE ${key} = ? AND length(${column}) = ?`, part, id, length));
    length += Array.from(part).length;
  }
  return out;
}

const batches = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / PRECHECK_BATCH) }, (_, i) => xs.slice(i * PRECHECK_BATCH, (i + 1) * PRECHECK_BATCH));

export async function buildImport(
  input: { addresses: V1Address[]; mail?: V1Mail[]; sent?: V1Sent[]; webhooks?: V1Webhook[]; held_names?: V1HeldName[] },
  mapping: Pick<Mapping, "token_format">,
  opts: MigrateOptions,
): Promise<{ statements: Stmt[]; precheck: Stmt[]; report: Report }> {
  input = { ...input, mail: input.mail?.map(noNul), sent: input.sent?.map(noNul), webhooks: input.webhooks?.map(noNul) };
  if (opts.redact && (opts.redactKey ?? "").length < 32) throw new Error("redact needs a redactKey of at least 32 characters");
  // A stand-in that keeps equality (same input, same output) and nothing else.
  const hashed = async (prefix: string, v: string) => `${prefix}-${(await hmacBase32(opts.redactKey!, `${prefix}:${v}`, 12)).toLowerCase()}`;
  const redactId = async (id: string | null) => (id ? `<${await hashed("m", id.toLowerCase())}@redacted.invalid>` : null);
  const redactDomain = async (d: string | null) => (d ? `${await hashed("d", d)}.invalid` : null);
  const out: Stmt[] = [];
  const report: Report = { addresses: 0, owners: 0, plans: {}, mail: 0, sent: 0, webhooks: 0, reserved_names: 0, chunked_bodies: 0, skipped: {}, notes: {} };
  const skip = (why: string) => (report.skipped[why] = (report.skipped[why] ?? 0) + 1);
  const note = (why: string) => (report.notes[why] = (report.notes[why] ?? 0) + 1);
  const owners = new Map<string, string>(); // v1 recovery email -> v2 owner email
  const inboxes = new Map<string, string>(); // v1 address -> inbox id
  const v2Addresses = new Map<string, string>(); // v1 address -> its v2 address (a keyed stand-in when redacted)
  const names = new Set<string>();
  const ours = { addresses: [] as string[], inboxIds: [] as string[], unverified: [] as { email: string; ownerId: string }[] };
  const mailCutoff = new Date(Date.parse(opts.now) - (opts.mailDays ?? V1_MESSAGE_TTL_DAYS) * 86_400_000).toISOString();
  const reserve = (local: string, reason: string) => {
    if (names.has(local)) return;
    names.add(local);
    out.push(stmt("INSERT OR IGNORE INTO v1_reserved_names (local, reason) VALUES (?, ?)", local, reason));
    report.reserved_names++;
  };

  for (const a of input.addresses) {
    const v1Address = a.address.trim().toLowerCase();
    const at = v1Address.lastIndexOf("@");
    const local = v1Address.slice(0, at);
    const recovery = a.recovery_email.trim().toLowerCase();
    if (at < 1 || !LOCAL.test(local)) { skip("address_unsupported"); continue; }
    // Every v1 name is held, migrated or not, so no one else can take it in v2.
    const redact = opts.redact && !a.synthetic;
    // Redacted: a keyed stand-in, not the row's position, so a delta run names every address as the first did
    // whatever v1 added, removed or reordered meanwhile.
    const name = redact ? await hashed("u", local) : local;
    reserve(name, "v1_live");
    if (opts.namesOnly) continue;
    const emailProblem = ownerEmailProblem(recovery, { DOMAIN: opts.domain, TRY_DOMAIN: opts.tryDomain, RESERVED_EMAIL_DOMAINS: opts.reservedEmailDomains });
    if (emailProblem === "invalid") { skip("recovery_email_invalid"); continue; }
    // Migrated, so the token keeps working; but no owner key or recovery mail is ever sent there.
    if (emailProblem === "reserved") note("recovery_email_reserved");
    if (!TOKEN_FORMS[mapping.token_format].test(a.token)) { skip("token_unrecognized"); continue; }
    if (inboxes.has(v1Address)) { skip("address_duplicate"); continue; }

    if (!owners.has(recovery)) owners.set(recovery, redact ? `${await hashed("o", recovery)}@example.invalid` : recovery);
    const email = owners.get(recovery)!;
    const address = `${name}@${opts.domain}`;
    const plan = a.plan && PLAN_QUOTAS[a.plan] !== undefined ? a.plan : "free";
    if (plan !== a.plan) skip("plan_unknown_used_free");
    const created = isoOf(a.created_at) ?? opts.now;
    const verified = a.recovery_verified ? 1 : 0;
    if (!verified) note("recovery_unverified");
    // Redacted: a token nobody knows, so staging accepts none of v1's.
    const tokenHash = redact ? await sha256Hex(`sm_${randomString(32)}`) : mapping.token_format === "plaintext" ? await sha256Hex(a.token) : a.token;
    const ownerId = await stableId("own", email);
    // Named after the v2 address: the rollback export (scripts/lib/export-back.ts, v1TokenPairs) finds each
    // token from its inbox's address. In production that is v1's address; redacted, the stand-in's, so no id
    // can be matched against a real address either.
    const tokenId = await stableId("tok", address);
    const inboxId = await stableId("ibx", address);
    inboxes.set(v1Address, inboxId);
    v2Addresses.set(v1Address, address);
    ours.addresses.push(address);
    ours.inboxIds.push(inboxId);
    if (!verified) ours.unverified.push({ email, ownerId });

    out.push(
      // An owner who already signed up to v2 with this email keeps their row.
      stmt(
        "INSERT OR IGNORE INTO owners (id, email, email_verified_at, owner_key_hash, created_at, full_tokens_allowed) VALUES (?, ?, ?, ?, ?, 1)",
        ownerId, email, verified ? created : null, `unset:${ownerId}`, created,
      ),
      // Joined to an existing v2 owner only when v1 had verified the recovery email; otherwise the token is
      // not created (a pre-check counts these) and the address waits for the owner's decision.
      // Never to an unclaimed owner (Stage A's no-signup first run): only a human-approved account.
      // Re-run: v1's newer token hash and plan win, unless v2 changed or revoked the token since.
      stmt(
        "INSERT INTO tokens (id, owner_id, token_hash, hash_scheme, profile, send_quota_daily, v1_plan, label, created_at) " +
          "SELECT ?, o.id, ?, 'sha256', 'full', ?, ?, ?, ? FROM owners o WHERE o.email = ? AND o.tier = 'verified' AND (o.id = ? OR ? = 1) " +
          "ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, v1_plan = excluded.v1_plan, send_quota_daily = excluded.send_quota_daily " +
          "WHERE tokens.v2_changed_at IS NULL AND tokens.revoked_at IS NULL",
        tokenId, tokenHash, PLAN_QUOTAS[plan]!, plan, address, created, email, ownerId, verified,
      ),
      // A v2 owner the token was joined to is opted in to Full tokens like a new one (FULL_TOKEN_POLICY).
      stmt("UPDATE owners SET full_tokens_allowed = 1 WHERE id = (SELECT owner_id FROM tokens WHERE id = ?) AND full_tokens_allowed = 0", tokenId),
      // Only DO NOTHING on this id: an address v2 gave someone else fails the run (UNIQUE inboxes.address).
      stmt(
        "INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, expires_at, created_at, origin, message_ttl_days) " +
          "SELECT ?, t.owner_id, t.id, ?, 1, NULL, ?, 'v1', ? FROM tokens t WHERE t.id = ? " +
          "AND NOT EXISTS (SELECT 1 FROM v1_deletions d WHERE d.kind = 'address' AND d.ref = ?) ON CONFLICT(id) DO NOTHING",
        inboxId, address, created, V1_MESSAGE_TTL_DAYS, tokenId, address,
      ),
    );
    report.addresses++;
    report.plans[plan] = (report.plans[plan] ?? 0) + 1;
  }
  report.owners = owners.size;
  for (const h of input.held_names ?? []) {
    const local = h.local.trim().toLowerCase();
    if (LOCAL.test(local)) reserve(opts.redact ? await hashed("held", local) : local, "v1_held");
  }

  // Read-only: each returns one count, and each must be 0 before the import is applied.
  const precheck: Stmt[] = [];
  for (const [i, group] of batches(ours.addresses.map((a, j) => [a, ours.inboxIds[j]!] as const)).entries()) {
    precheck.push(stmt(
      `SELECT 'address_conflicts_${i + 1}' AS check_name, COUNT(*) AS n FROM inboxes WHERE address IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))`,
      JSON.stringify(group.map((g) => g[0])), JSON.stringify(group.map((g) => g[1])),
    ));
  }
  for (const [i, group] of batches(ours.unverified).entries()) {
    precheck.push(stmt(
      `SELECT 'unverified_joins_${i + 1}' AS check_name, COUNT(*) AS n FROM owners WHERE email IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))`,
      JSON.stringify(group.map((g) => g.email)), JSON.stringify(group.map((g) => g.ownerId)),
    ));
  }
  if (opts.namesOnly) return { statements: out, precheck: [], report };

  // Copied only into an inbox that is still live: an address deleted in v2 stays deleted.
  const LIVE = "FROM inboxes i WHERE i.id = ? AND i.deleted_at IS NULL";
  const seen: string[] = []; // every v1 mail id of this export, copied or not (delta run, below)
  for (const [n, m] of (input.mail ?? []).entries()) {
    const inboxId = inboxes.get(m.address.trim().toLowerCase());
    const received = isoOf(m.received_at);
    if (!inboxId) { skip("mail_without_address"); continue; }
    // v1's own mail id, as v1_bodies, tombstones and the delta run hold it: a stand-in when redacted.
    const v1Id = opts.redact ? await hashed("v1m", m.id) : m.id;
    seen.push(v1Id);
    if (!received) { skip("mail_bad_date"); continue; }
    if (received < mailCutoff) { skip("mail_older_than_ttl"); continue; }
    // Redacted, every id is derived from the stand-in, so none can be matched against a known v1 id.
    const id = await stableId("em", v1Id);
    const realDomain = m.from_addr ? domainOf(m.from_addr.toLowerCase()) : null;
    const senderDomain = opts.redact ? await redactDomain(realDomain) : realDomain;
    const from = opts.redact ? (m.from_addr ? `sender@${senderDomain ?? "example.invalid"}` : null) : m.from_addr?.toLowerCase() ?? null;
    // From v1's own headers, so a reply that arrives after cutover joins the same conversation. Redacted:
    // from the keyed stand-ins, so no thread id can be matched against a known Message-ID.
    const messageIdHeader = opts.redact ? await redactId(m.message_id) : m.message_id;
    const inReplyTo = opts.redact ? await redactId(m.in_reply_to) : m.in_reply_to;
    const threadId = await threadIdOf({ inReplyTo, messageId: messageIdHeader }, id);
    const site = senderDomain && (opts.redact ? senderDomain : baseDomain(senderDomain));
    out.push(
      stmt(
        "INSERT OR IGNORE INTO messages (id, inbox_id, received_at, from_address, from_name, subject, message_id_header, in_reply_to, thread_id, " +
          "sender_domain, sender_site, sender_verified, flags_json, body_retained, read_at, archived_at) " +
          `SELECT ?, i.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '["migrated","sender_unverified"]', 0, ?, ? ${LIVE} ` +
          // Nor does a message the user deleted in v2.
          "AND NOT EXISTS (SELECT 1 FROM v1_deletions d WHERE d.kind = 'mail' AND d.ref = ?)",
        id, received, from, opts.redact ? (m.from_name ? "Sender" : null) : m.from_name, opts.redact ? `Subject ${n + 1}` : m.subject,
        messageIdHeader, inReplyTo,
        threadId, senderDomain, site, m.is_read ? received : null, m.is_archived ? received : null, inboxId, v1Id,
      ),
      // Re-run: v1's read and archive marks, unless the user changed them in v2 since.
      stmt(
        "UPDATE messages SET read_at = CASE WHEN ? = 1 THEN coalesce(read_at, ?) END, archived_at = CASE WHEN ? = 1 THEN coalesce(archived_at, ?) END " +
          "WHERE id = ? AND EXISTS (SELECT 1 FROM v1_bodies b WHERE b.message_id = messages.id AND b.v2_changed_at IS NULL)",
        m.is_read ? 1 : 0, received, m.is_archived ? 1 : 0, received, id,
      ),
    );
    const code = m.otp_code && (opts.redact ? redactCode(m.otp_code) : m.otp_code);
    if (code) out.push(stmt("INSERT OR IGNORE INTO extractions (id, message_id, kind, value, rank) SELECT ?, m.id, 'code', ?, 1 FROM messages m WHERE m.id = ?", await stableId("ex", `${v1Id}:code`), code, id));
    if (m.otp_link) {
      let host: string | null = null;
      try { host = new URL(m.otp_link).hostname; } catch { /* not a URL: no link */ }
      if (host && opts.redact) host = await redactDomain(host);
      const link = host && (opts.redact ? `https://${host}/redacted` : m.otp_link);
      if (link) out.push(stmt("INSERT OR IGNORE INTO extractions (id, message_id, kind, value, host, rank) SELECT ?, m.id, 'link', ?, ?, 1 FROM messages m WHERE m.id = ?", await stableId("ex", `${v1Id}:link`), link, host, id));
    }
    // Bodies longer than one statement allows are appended piece by piece (appends). The insert carries at most
    // one piece: the text's first; the HTML starts empty and is appended whole.
    const bodyText = opts.redact ? blank(m.body_text) : m.body_text;
    const text = chunks(bodyText ?? "");
    const html = chunks((opts.redact ? blank(m.body_html) : m.body_html) ?? "");
    out.push(stmt("INSERT OR IGNORE INTO v1_bodies (message_id, v1_id, body_text, body_html) SELECT m.id, ?, ?, ? FROM messages m WHERE m.id = ?", v1Id, m.body_text === null ? null : text[0]!, m.body_html === null ? null : "", id));
    if (m.body_text !== null) out.push(...appends("v1_bodies", "message_id", id, "body_text", text.slice(1), Array.from(text[0]!).length));
    if (m.body_html !== null) out.push(...appends("v1_bodies", "message_id", id, "body_html", html, 0));
    // As inbound mail's (src/inbound/handler.ts): the subject and sender lower-cased here (SQLite's lower() is
    // ASCII only), then v1's body text, capped at SEARCH_TEXT_CHARS code points.
    const subject = opts.redact ? `Subject ${n + 1}` : m.subject;
    const fromName = opts.redact ? (m.from_name ? "Sender" : null) : m.from_name;
    const body = Array.from((bodyText ?? "").toLowerCase()).slice(0, SEARCH_TEXT_CHARS).join("");
    const searchable = [subject, fromName, from].filter((v) => v).map((v) => v!.toLowerCase()).concat(body ? [body] : []).join("\n");
    if (searchable.trim()) {
      out.push(...chunks(searchable).map((part, i, all) =>
        i === 0
          ? stmt("INSERT OR IGNORE INTO search_text (message_id, body) SELECT m.id, ? FROM messages m WHERE m.id = ?", part, id)
          : stmt("UPDATE search_text SET body = body || ? WHERE message_id = ? AND length(body) = ?", part, id, Array.from(all.slice(0, i).join("")).length),
      ));
    }
    if (text.length > 1 || html.length > 1) report.chunked_bodies++;
    report.mail++;
  }

  // Delta run: mail copied by an earlier run that v1 no longer has (deleted there, or expired) goes, unless the
  // user changed it in v2. Only in this run's addresses, and never when the export has no mail at all: a
  // mail query that returned nothing must not empty v2.
  if (seen.length) {
    out.push(stmt("DELETE FROM v1_delta"));
    for (const group of batches(seen)) out.push(stmt("INSERT OR IGNORE INTO v1_delta (kind, id) SELECT 'seen', value FROM json_each(?)", JSON.stringify(group)));
    for (const group of batches(ours.inboxIds)) {
      out.push(stmt(
        "INSERT OR IGNORE INTO v1_delta (kind, id) SELECT 'drop', m.id FROM messages m JOIN v1_bodies b ON b.message_id = m.id " +
          "WHERE m.inbox_id IN (SELECT value FROM json_each(?)) AND b.v2_changed_at IS NULL AND NOT EXISTS (SELECT 1 FROM v1_delta s WHERE s.kind = 'seen' AND s.id = b.v1_id)",
        JSON.stringify(group),
      ));
    }
    const DROP = "(SELECT id FROM v1_delta WHERE kind = 'drop')";
    out.push(
      stmt(`DELETE FROM extractions WHERE message_id IN ${DROP}`),
      stmt(`DELETE FROM search_text WHERE message_id IN ${DROP}`),
      stmt(`DELETE FROM v1_bodies WHERE message_id IN ${DROP}`),
      stmt(`DELETE FROM messages WHERE id IN ${DROP}`),
      stmt("DELETE FROM v1_delta"),
    );
  }

  for (const [n, s] of (input.sent ?? []).entries()) {
    const inboxId = inboxes.get(s.address.trim().toLowerCase());
    const sentAt = isoOf(s.sent_at);
    if (!inboxId) { skip("sent_without_address"); continue; }
    if (!sentAt || sentAt < mailCutoff) { skip("sent_older_than_ttl"); continue; }
    const id = await stableId("snt", opts.redact ? await hashed("v1s", s.id) : s.id);
    const messageId = s.message_id ?? `<${id}@${opts.domain}>`;
    // As v1_bodies: one piece per statement at most.
    const text = chunks((opts.redact ? blank(s.body_text) : s.body_text) ?? "");
    const html = chunks((opts.redact ? blank(s.body_html) : s.body_html) ?? "");
    out.push(
      stmt(
        "INSERT OR IGNORE INTO sent_messages (id, token_id, owner_id, inbox_id, to_address, subject, body_text, body_html, message_id_header, thread_id, status, created_at) " +
          `SELECT ?, i.assigned_token, i.owner_id, i.id, ?, ?, ?, ?, ?, ?, 'sent', ? ${LIVE} AND i.assigned_token IS NOT NULL`,
        id, opts.redact ? "recipient@example.invalid" : s.to_addr, opts.redact ? `Sent ${n + 1}` : s.subject ?? "",
        s.body_text === null ? null : text[0]!, s.body_html === null ? null : "",
        opts.redact ? (await redactId(messageId))! : messageId, await threadIdOf({ messageId: opts.redact ? await redactId(messageId) : messageId }, id), sentAt, inboxId,
      ),
    );
    if (s.body_text !== null) out.push(...appends("sent_messages", "id", id, "body_text", text.slice(1), Array.from(text[0]!).length));
    if (s.body_html !== null) out.push(...appends("sent_messages", "id", id, "body_html", html, 0));
    report.sent++;
  }

  for (const w of input.webhooks ?? []) {
    const address = w.address.trim().toLowerCase();
    const inboxId = inboxes.get(address);
    if (!inboxId) { skip("webhook_without_address"); continue; }
    // As PUT /api/webhook checks it: never into this server's zones, TRY_DOMAIN's included.
    if (webhookUrlProblem(w.url, opts.domain, [opts.tryDomain])) { skip("webhook_url_refused"); continue; }
    const v2Address = v2Addresses.get(address)!;
    out.push(
      stmt(
        // Re-run: v1's newer URL and secret win unless the user changed or deleted the webhook in v2.
        "INSERT INTO webhooks (id, owner_id, token_id, url, secret, format, created_at) " +
          "SELECT ?, i.owner_id, t.id, ?, ?, 'v1', ? FROM inboxes i JOIN tokens t ON t.id = i.assigned_token " +
          "WHERE i.id = ? AND i.deleted_at IS NULL AND t.revoked_at IS NULL " +
          "AND NOT EXISTS (SELECT 1 FROM v1_deletions d WHERE d.kind = 'webhook' AND d.ref = i.address) " +
          "ON CONFLICT(id) DO UPDATE SET url = excluded.url, secret = excluded.secret WHERE webhooks.v2_changed_at IS NULL",
        await stableId("whk", v2Address), opts.redact ? `https://${await hashed("h", v2Address)}.example.com/hook` : w.url,
        opts.redact || !w.secret ? `whsec_${randomString(32)}` : w.secret, opts.now, inboxId,
      ),
    );
    report.webhooks++;
  }
  return { statements: out, precheck, report };
}
