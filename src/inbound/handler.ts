// Inbound pipeline: each message is processed once, here. Requests read only the D1 summary.
// Nothing from the message (subject, body, names, addresses) is ever logged: ids and domains only.
import { audit } from "../audit";
import type { Env } from "../env";
import { newId } from "../lib/crypto";
import { domainOf } from "../lib/domains";
import { nowIso } from "../lib/time";
import { readSettings } from "../settings";
import { isSenderVerified, readAuthResults } from "./auth-results";
import { extractCodes, extractLinks, type LinkResult } from "./extract";
import { scanFlags } from "./flags";
import { cleanHtml, cleanText } from "./hidden-text";
import { parseEmail, type ParsedEmail } from "./parse";

export const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
// Bounds on what one message can write to D1.
const MAX_SUBJECT_CHARS = 300;
const MAX_FROM_NAME_CHARS = 120;
const MAX_HEADER_CHARS = 998; // addresses and message ids: one header line
const MAX_LINKS = 20; // each of kept and ignored
const MAX_URL_CHARS = 4096;

interface InboxRow {
  id: string;
  owner_id: string;
  for_domain: string | null;
  settings_json: string | null;
}

interface Summary {
  fromAddress: string | null;
  fromName: string | null;
  subject: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  senderDomain: string | null;
  verified: boolean;
  auth: object | null;
  flags: string[];
  codes: string[];
  links: LinkResult;
}

// Cuts without splitting a surrogate pair.
const truncate = (s: string | null, max: number) => (s === null ? null : s.slice(0, max).replace(/[\uD800-\uDBFF]$/, ""));

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

const storable = <T extends { url: string }>(links: T[]) => links.filter((l) => l.url.length <= MAX_URL_CHARS).slice(0, MAX_LINKS);

// What we store when the message can't be parsed: nothing taken from it.
const UNPARSED: Summary = {
  fromAddress: null,
  fromName: null,
  subject: null,
  messageId: null,
  inReplyTo: null,
  senderDomain: null,
  verified: false,
  auth: null,
  flags: ["unparsed", "sender_unverified"],
  codes: [],
  links: { kept: [], ignored: [] },
};

async function summarize(parsed: ParsedEmail, forDomain: string | null, env: Env): Promise<Summary> {
  const auth = readAuthResults(parsed.headers, env.TRUSTED_AUTHSERV_ID);
  const senderDomain = domainOf(parsed.fromAddress);
  const verified = isSenderVerified(auth, senderDomain);
  // HTML is what a reader sees; text/plain is used only when there is none.
  const clean = parsed.html ? await cleanHtml(parsed.html) : cleanText(parsed.text ?? "");
  const flags = scanFlags({ subject: parsed.subject, fromName: parsed.fromName, body: clean.text }, clean.hiddenRemoved, verified);
  // Fail closed: if the HTML can't be read, extract nothing, from it or anything else.
  const failed = clean.status === "parse_failed";
  if (failed) flags.push("html_unparsed");
  const links = extractLinks(clean.links, clean.text, forDomain ?? senderDomain);
  return {
    fromAddress: truncate(parsed.fromAddress, MAX_HEADER_CHARS),
    fromName: truncate(parsed.fromName, MAX_FROM_NAME_CHARS),
    subject: truncate(parsed.subject, MAX_SUBJECT_CHARS),
    messageId: truncate(parsed.messageId, MAX_HEADER_CHARS),
    inReplyTo: truncate(parsed.inReplyTo, MAX_HEADER_CHARS),
    senderDomain,
    verified,
    // <style> rules trip on ordinary preheaders, so this is recorded but is not a flag.
    auth: clean.styleRulesHide ? { ...auth, style_rules_hide: true } : auth,
    flags,
    codes: failed ? [] : extractCodes(parsed.subject, clean.text),
    links: failed ? { kept: [], ignored: [] } : { kept: storable(links.kept), ignored: storable(links.ignored) },
  };
}

// One batch, so the message and its extractions are written together or not at all.
async function store(
  db: D1Database,
  m: { id: string; inboxId: string; receivedAt: string; size: number; r2Key: string | null },
  s: Summary,
): Promise<void> {
  const stmts = [
    db
      .prepare(
        "INSERT INTO messages (id, inbox_id, received_at, from_address, from_name, subject, message_id_header, in_reply_to, thread_id, " +
          "sender_domain, sender_verified, auth_json, size_bytes, r2_key, flags_json, body_retained) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        m.id, m.inboxId, m.receivedAt, s.fromAddress, s.fromName, s.subject, s.messageId, s.inReplyTo, s.inReplyTo ?? s.messageId,
        s.senderDomain, s.verified ? 1 : 0, s.auth && JSON.stringify(s.auth), m.size, m.r2Key, JSON.stringify(s.flags), m.r2Key ? 1 : 0,
      ),
    ...s.codes.map((value, i) =>
      db.prepare("INSERT INTO extractions (id, message_id, kind, value, rank) VALUES (?, ?, 'code', ?, ?)").bind(newId("ex"), m.id, value, s.codes.length - i),
    ),
    ...s.links.kept.map((l) =>
      db.prepare("INSERT INTO extractions (id, message_id, kind, value, host, rank) VALUES (?, ?, 'link', ?, ?, ?)").bind(newId("ex"), m.id, l.url, l.host, l.rank),
    ),
    ...s.links.ignored.map((l) =>
      db
        .prepare("INSERT INTO extractions (id, message_id, kind, value, host, ignored_reason) VALUES (?, ?, 'link', ?, ?, ?)")
        .bind(newId("ex"), m.id, l.url, l.host, l.reason),
    ),
  ];
  await db.batch(stmts);
}

// Never throws: a thrown error would make Email Routing retry or bounce with no control over either.
// When we can't keep a message we reject it, so the sender learns of it instead of it vanishing.
export async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const address = message.to.trim().toLowerCase();
  const recipientDomain = domainOf(address);
  const reject = (reason: string) => {
    console.warn("email_rejected", JSON.stringify({ recipient_domain: recipientDomain, reason }));
    message.setReject(reason);
  };
  const messageId = newId("em");
  let r2Key: string | null = null;
  try {
    const now = nowIso();
    const inbox = await env.DB
      .prepare(
        "SELECT i.id, i.owner_id, i.for_domain, o.settings_json FROM inboxes i JOIN owners o ON o.id = i.owner_id " +
          "WHERE i.address = ? AND i.deleted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > ?)",
      )
      .bind(address, now)
      .first<InboxRow>();
    if (!inbox) return reject("Unknown or expired address");
    if (message.rawSize > MAX_MESSAGE_BYTES) return reject("Message too large");

    const settings = readSettings(inbox.settings_json);
    const raw = await new Response(message.raw).arrayBuffer();
    r2Key = `${inbox.id}/${messageId}.eml`;
    await env.MAIL.put(r2Key, raw);

    let summary: Summary;
    try {
      summary = await summarize(await parseEmail(raw), inbox.for_domain, env);
    } catch (error) {
      console.warn("email_parse_failed", JSON.stringify({ message_id: messageId, inbox_id: inbox.id, error: errorName(error) }));
      summary = UNPARSED;
    }

    // The owner's choice applies to unparsed mail too.
    if (settings.discard_bodies) {
      await env.MAIL.delete(r2Key);
      r2Key = null;
    }
    await store(env.DB, { id: messageId, inboxId: inbox.id, receivedAt: now, size: raw.byteLength, r2Key }, summary);
    await audit(env.DB, {
      ownerId: inbox.owner_id,
      action: "email.received",
      target: messageId,
      result: "ok",
      detail: { sender_domain: summary.senderDomain, sender_verified: summary.verified, flags: summary.flags },
    });
  } catch (error) {
    console.error("email_store_failed", JSON.stringify({ message_id: messageId, recipient_domain: recipientDomain, error: errorName(error) }));
    if (r2Key) {
      try {
        await env.MAIL.delete(r2Key);
      } catch (cleanup) {
        console.error("email_orphan", JSON.stringify({ r2_key: r2Key, error: errorName(cleanup) }));
      }
    }
    reject("Temporary processing error");
  }
}
