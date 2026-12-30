// Inbound pipeline: each message is processed once, here. Requests read only the D1 summary.
// Nothing from the message (subject, body, names, addresses) is ever logged: ids and domains only.
import { audit } from "../audit";
import type { Env } from "../env";
import { newId } from "../lib/crypto";
import { baseDomain, domainOf, senderSite } from "../lib/domains";
import { HOUR } from "../lib/ratelimit";
import { nowIso } from "../lib/time";
import { isSynthetic, track } from "../metrics";
import { findOptout } from "../optout";
import { purgeInbox, queuePurge } from "../purge";
import { readSettings } from "../settings";
import { demoSenderAccepted, isDemoInbox } from "../start";
import { readAuthResults, verifySender } from "./auth-results";
import { extractCodes, extractLinks, type LinkResult } from "./extract";
import { scanFlags } from "./flags";
import { forgeryReason } from "./forgery";
import { holdReason } from "./holds";
import { cleanHtml, cleanText } from "./hidden-text";
import { parseEmail, type ParsedEmail } from "./parse";

export const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
// Demo inboxes (POST /v2/start): only our own demo mail, a few small messages, never a body stored.
export const MAX_DEMO_MESSAGE_BYTES = 64 * 1024;
export const MAX_DEMO_MESSAGES = 3;
// Inbox caps. All are soft: deliveries running at the same time may go slightly over.
// Unverified mail, so that a flood of it can't hold back mail from a real sender: an inbox that expires
// refuses more for good past a total, and every inbox defers more past an hourly rate.
export const MAX_UNVERIFIED_HELD = 500;
export const MAX_UNVERIFIED_PER_HOUR = 100;
// Ceilings for every inbox, since anyone can authenticate a domain of their own. Past either, all mail is deferred.
export const MAX_VERIFIED_PER_HOUR = 300;
export const MAX_INBOX_MESSAGES = 2000;
// One pass over the (inbox_id, sender_verified, received_at) index. Binds: an hour ago, inbox.
export const INBOX_COUNTS_SQL =
  "SELECT COUNT(*) AS total, " +
  "COUNT(CASE WHEN sender_verified = 0 THEN 1 END) AS unverified, " +
  "COUNT(CASE WHEN sender_verified = 0 AND received_at > ?1 THEN 1 END) AS unverified_recent, " +
  "COUNT(CASE WHEN sender_verified = 1 AND received_at > ?1 THEN 1 END) AS verified_recent " +
  "FROM messages WHERE inbox_id = ?2";
// Bounds on what one message can write to D1.
const MAX_SUBJECT_CHARS = 300;
const MAX_FROM_NAME_CHARS = 120;
const MAX_HEADER_CHARS = 998; // addresses and message ids: one header line
const MAX_LINKS = 20; // each of kept and ignored
const MAX_URL_CHARS = 4096;
// One answer for every permanent rejection, so it doesn't reveal whether an address exists.
const REJECT_MESSAGE = "Address not accepted";

interface InboxRow {
  id: string;
  owner_id: string;
  tier: string;
  for_domain: string | null;
  any_sender: number;
  expires_at: string | null;
  settings_json: string | null;
  // The agent's latest wait on the inbox, or its creation when it never waited.
  window_from: string;
}

// The sender rule wait_for_code applies: verified, and from the inbox's site unless it takes any sender. An
// inbox that takes any sender still never trusts a site that opted out of ShellMail (src/optout.ts).
async function trustedForInbox(db: D1Database, s: Summary, inbox: InboxRow): Promise<boolean> {
  if (!s.verified) return false;
  const site = senderSite(s.senderDomain);
  if (inbox.any_sender === 1 || inbox.for_domain === null) return !site || !(await findOptout(db, site));
  return site === baseDomain(inbox.for_domain);
}

export const DEFAULT_GRACE_MINUTES = 15;

// How long after the agent creates an inbox or waits on it arriving mail may still hand it a code.
export function graceMs(env: Pick<Env, "CODE_GRACE_MINUTES">): number {
  const n = Number(env.CODE_GRACE_MINUTES);
  const minutes = Number.isInteger(n) && n >= 1 && n <= 1440 ? n : DEFAULT_GRACE_MINUTES;
  return minutes * 60_000;
}

interface InboxCounts {
  total: number;
  unverified: number;
  unverified_recent: number;
  verified_recent: number;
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
  links: { kept: LinkResult["kept"]; ignored: ReturnType<typeof rankIgnored> };
  // Why the mail is held for the owner (src/inbound/holds.ts), or null.
  held: string | null;
}

// Cuts without splitting a surrogate pair.
const truncate = (s: string | null, max: number) => (s === null ? null : s.slice(0, max).replace(/[\uD800-\uDBFF]$/, ""));

const errorName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

const storable = <T extends { url: string }>(links: T[]) => links.filter((l) => l.url.length <= MAX_URL_CHARS).slice(0, MAX_LINKS);

// Ignored links come with the rank they would have had on their own domain's mail, from the URL, its label
// and the words before it. Ranked first, so that footer links cannot push one past the storage limit.
const rankIgnored = (links: LinkResult["ignored"]) => [...links].sort((a, b) => b.rank - a.rank);

// What we store when the message can't be processed: nothing taken from it.
const unparsed = (): Summary => ({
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
  held: null,
});

async function summarize(parsed: ParsedEmail, recipient: string, receivedAt: Date, inbox: Pick<InboxRow, "for_domain">, env: Env): Promise<Summary> {
  const forDomain = inbox.for_domain;
  const auth = readAuthResults(parsed.headers, env.TRUSTED_AUTHSERV_ID);
  const senderDomain = domainOf(parsed.fromAddress);
  const { verified, reason, subjectUnsigned } = verifySender(auth, { fromDomain: senderDomain, headers: parsed.headers, headerMalformed: parsed.headerMalformed, recipient, receivedAt });
  // HTML is what a reader sees; text/plain is used only when there is none.
  const clean = parsed.html ? await cleanHtml(parsed.html) : cleanText(parsed.text ?? "");
  const flags = scanFlags({ subject: parsed.subject, fromName: parsed.fromName, body: clean.text }, clean.hiddenRemoved, verified);
  // Fail closed: if the HTML can't be read, extract nothing, from it or anything else.
  const failed = clean.status === "parse_failed";
  if (failed) flags.push("html_unparsed");
  const links = extractLinks(clean.links, clean.text, forDomain ?? senderDomain, clean.actionLinks);
  const kept = storable(links.kept);
  // Read from the whole subject, signed or not: a hold only ever keeps content back.
  const hold = failed ? null : holdReason({ subject: parsed.subject, text: clean.text, links: kept.map((l) => l.url) });
  return {
    fromAddress: truncate(parsed.fromAddress, MAX_HEADER_CHARS),
    fromName: truncate(parsed.fromName, MAX_FROM_NAME_CHARS),
    // Not stored when unsigned, so no view can show it.
    subject: subjectUnsigned ? null : truncate(parsed.subject, MAX_SUBJECT_CHARS),
    messageId: truncate(parsed.messageId, MAX_HEADER_CHARS),
    inReplyTo: truncate(parsed.inReplyTo, MAX_HEADER_CHARS),
    senderDomain,
    verified,
    // <style> rules trip on ordinary preheaders, so this is recorded but is not a flag.
    auth: { ...auth, ...(reason && { unverified_reason: reason }), ...(clean.styleRulesHide && { style_rules_hide: true }) },
    flags,
    codes: failed ? [] : extractCodes(subjectUnsigned ? "" : parsed.subject, clean.text),
    links: failed ? { kept: [], ignored: [] } : { kept, ignored: storable(rankIgnored(links.ignored)) },
    // "sign_in" is settled in handleEmail, which knows what the site sent before.
    held: hold,
  };
}

// One batch, so the message and its extractions are written together or not at all.
async function store(
  db: D1Database,
  m: { id: string; inboxId: string; receivedAt: string; size: number; r2Key: string | null; requested: boolean },
  s: Summary,
): Promise<void> {
  const stmts = [
    db
      .prepare(
        "INSERT INTO messages (id, inbox_id, received_at, from_address, from_name, subject, message_id_header, in_reply_to, thread_id, " +
          "sender_domain, sender_site, sender_verified, auth_json, size_bytes, r2_key, flags_json, body_retained, requested, held_reason) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        m.id, m.inboxId, m.receivedAt, s.fromAddress, s.fromName, s.subject, s.messageId, s.inReplyTo, s.inReplyTo ?? s.messageId,
        s.senderDomain, senderSite(s.senderDomain), s.verified ? 1 : 0, s.auth && JSON.stringify(s.auth), m.size, m.r2Key, JSON.stringify(s.flags), m.r2Key ? 1 : 0,
        m.requested ? 1 : 0, s.held,
      ),
    ...s.codes.map((value, i) =>
      db.prepare("INSERT INTO extractions (id, message_id, kind, value, rank) VALUES (?, ?, 'code', ?, ?)").bind(newId("ex"), m.id, value, s.codes.length - i),
    ),
    ...s.links.kept.map((l) =>
      db.prepare("INSERT INTO extractions (id, message_id, kind, value, host, rank) VALUES (?, ?, 'link', ?, ?, ?)").bind(newId("ex"), m.id, l.url, l.host, l.rank),
    ),
    ...s.links.ignored.map((l) =>
      db
        .prepare("INSERT INTO extractions (id, message_id, kind, value, host, ignored_reason, rank) VALUES (?, ?, 'link', ?, ?, ?, ?)")
        .bind(newId("ex"), m.id, l.url, l.host, l.reason, l.rank),
    ),
    // Deleted or expired while this message was processed: queued in the same write, in case the handler is
    // killed before it can purge.
    db
      .prepare(
        "INSERT INTO purge_queue (inbox_id, queued_at) SELECT id, ?2 FROM inboxes WHERE id = ?1 AND (deleted_at IS NOT NULL OR expires_at <= ?2) " +
          "ON CONFLICT(inbox_id) DO UPDATE SET queued_at = excluded.queued_at",
      )
      .bind(m.inboxId, nowIso()),
  ];
  await db.batch(stmts);
}

// POST /v2/demo/send: the demo message is written into the demo inbox through the same store() as inbound
// mail, so no real mail is sent. Its sender is ours by construction, marked verified-demo. Returns false if
// the inbox already holds its MAX_DEMO_MESSAGES.
export async function writeDemoMessage(env: Env, inbox: { id: string; ownerId: string }, from: string, code: string): Promise<boolean> {
  const held = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE inbox_id = ?").bind(inbox.id).first<number>("n");
  if ((held ?? 0) >= MAX_DEMO_MESSAGES) return false;
  const subject = "Your ShellMail demo code";
  const text = `Your ShellMail demo verification code is ${code}. It shows that your agent's inbox receives mail and reads codes.`;
  const summary: Summary = {
    fromAddress: from,
    fromName: "ShellMail Demo",
    subject,
    messageId: `<${newId("em")}@shellmail-demo>`,
    inReplyTo: null,
    senderDomain: domainOf(from),
    verified: true,
    auth: { source: "verified-demo" },
    flags: [],
    codes: extractCodes(subject, text),
    links: { kept: [], ignored: [] },
    held: null,
  };
  const messageId = newId("em");
  // The agent asked for this one (POST /v2/demo/send), whenever it last waited.
  await store(env.DB, { id: messageId, inboxId: inbox.id, receivedAt: nowIso(), size: text.length, r2Key: null, requested: true }, summary);
  await audit(env.DB, { ownerId: inbox.ownerId, action: "email.received", target: messageId, result: "ok", detail: { sender_site: senderSite(summary.senderDomain), sender_verified: true, flags: [], demo: true } });
  track(env, "email_received", { outcome: "stored", verified: true, unparsed: false, flagged: false, synthetic: false });
  return true;
}

// Parses and summarizes, failing closed: mail we can't process is kept as unparsed with nothing extracted.
async function summarizeOrFailClosed(
  raw: ArrayBuffer,
  recipient: string,
  receivedAt: Date,
  inbox: Pick<InboxRow, "for_domain">,
  env: Env,
  ids: { message_id: string; inbox_id: string },
): Promise<Summary> {
  const failClosed = (event: string, error: unknown) => {
    console.warn(event, JSON.stringify({ ...ids, error: errorName(error) }));
    return unparsed();
  };
  let parsed: ParsedEmail;
  try {
    parsed = await parseEmail(raw);
  } catch (error) {
    return failClosed("email_parse_failed", error);
  }
  try {
    return await summarize(parsed, recipient, receivedAt, inbox, env);
  } catch (error) {
    return failClosed("email_summarize_failed", error);
  }
}

// The inbox may have been deleted while its message was being processed, after the purge had already run.
// The message is committed by now, so a failure here is logged and queued: it must not fail delivery.
async function purgeIfGone(env: Env, inboxId: string, messageId: string): Promise<void> {
  try {
    const live = await env.DB
      .prepare("SELECT 1 FROM inboxes WHERE id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
      .bind(inboxId, nowIso())
      .first();
    if (!live) await purgeInbox(env, inboxId);
  } catch (error) {
    console.error("email_late_purge_failed", JSON.stringify({ inbox_id: inboxId, message_id: messageId, error: errorName(error) }));
    // The check itself may be what failed, so the inbox may be live: retention only unqueues a live one.
    await queuePurge(env, inboxId);
  }
}

class InboxBusy extends Error {
  override name = "InboxBusy";
}

// setReject is a permanent (5xx) refusal, used only for mail we will never accept. A transient failure
// (D1 or R2 down, or a busy inbox) is thrown, so Cloudflare answers with a temporary 4xx and the sender retries.
export async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const address = message.to.trim().toLowerCase();
  const recipientDomain = domainOf(address);
  // The inbox's owner once known, so the canary's refused and deferred mail is marked synthetic too.
  let ownerId: string | null = null;
  const reject = (reason: "unknown_address" | "too_large" | "inbox_full" | "sender") => {
    console.warn("email_rejected", JSON.stringify({ recipient_domain: recipientDomain, reason }));
    track(env, "email_received", { outcome: `rejected_${reason}` as const, verified: false, unparsed: false, flagged: false, synthetic: isSynthetic(env, ownerId) });
    message.setReject(REJECT_MESSAGE);
  };
  const messageId = newId("em");
  let r2Key: string | null = null;
  let storedIn: string;
  try {
    const now = nowIso();
    const inbox = await env.DB
      .prepare(
        "SELECT i.id, i.owner_id, i.for_domain, i.any_sender, i.expires_at, COALESCE(i.last_wait_at, i.created_at) AS window_from, o.settings_json, o.tier " +
          "FROM inboxes i JOIN owners o ON o.id = i.owner_id " +
          "WHERE i.address = ? AND i.deleted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > ?)",
      )
      .bind(address, now)
      .first<InboxRow>();
    if (!inbox) return reject("unknown_address");
    ownerId = inbox.owner_id;
    const demo = isDemoInbox(env, address, inbox.tier);
    if (message.rawSize > (demo ? MAX_DEMO_MESSAGE_BYTES : MAX_MESSAGE_BYTES)) return reject("too_large");
    const held = (await env.DB.prepare(INBOX_COUNTS_SQL).bind(new Date(Date.now() - HOUR).toISOString(), inbox.id).first<InboxCounts>())!;
    if (demo && held.total >= MAX_DEMO_MESSAGES) return reject("inbox_full");
    // Thrown, not rejected: the sender is told to try again later. Comes first, so a full inbox never rejects for good.
    if (held.total >= MAX_INBOX_MESSAGES || held.verified_recent >= MAX_VERIFIED_PER_HOUR) throw new InboxBusy();

    const raw = await new Response(message.raw).arrayBuffer();
    const summary = await summarizeOrFailClosed(raw, address, new Date(now), inbox, env, { message_id: messageId, inbox_id: inbox.id });
    // These need the summary to know the sender, so they come after it and before anything is written.
    // A demo inbox takes only verified mail from our demo sender, so it is worth nothing to anyone else.
    if (demo && !(summary.verified && demoSenderAccepted(env, summary.fromAddress))) return reject("sender");
    if (!summary.verified) {
      if (inbox.expires_at !== null && held.unverified >= MAX_UNVERIFIED_HELD) return reject("inbox_full");
      if (held.unverified_recent >= MAX_UNVERIFIED_PER_HOUR) throw new InboxBusy();
    }
    // An owner who discards bodies never has one written; extraction works from memory.
    if (!demo && !readSettings(inbox.settings_json).discard_bodies) {
      r2Key = `${inbox.id}/${messageId}.eml`;
      await env.MAIL.put(r2Key, raw);
    }
    // Only mail that passes the inbox's sender rule is held: wait_for_code ignores the rest anyway, and a hold would
    // let any sender with a domain of its own raise held-mail alerts and digests (src/held-digest.ts) for the owner.
    if (summary.held && !(await trustedForInbox(env.DB, summary, inbox))) summary.held = null;
    // A sign-in link or login code is released only as the first verified mail the inbox ever got from the
    // sender's site: a fresh address has no account there yet, so it is the agent's own signup. After any earlier
    // mail from the site (delivered or not), an account may exist, and the link may be someone else signing in.
    if (summary.held === "sign_in" && summary.verified) {
      const earlier = await env.DB
        .prepare("SELECT 1 FROM messages WHERE inbox_id = ? AND sender_verified = 1 AND sender_site = ? LIMIT 1")
        .bind(inbox.id, senderSite(summary.senderDomain))
        .first();
      if (!earlier) summary.held = null;
    }
    // Decided now, from the inbox as it stands: mail that arrives long after the agent last created or waited on
    // the inbox was not asked for by it, and wait_for_code will not hand its code over.
    const requested = Date.parse(now) - Date.parse(inbox.window_from) <= graceMs(env);
    await store(env.DB, { id: messageId, inboxId: inbox.id, receivedAt: now, size: raw.byteLength, r2Key, requested }, summary);
    storedIn = inbox.id;
    await audit(env.DB, {
      ownerId: inbox.owner_id,
      action: "email.received",
      target: messageId,
      result: "ok",
      // The site only: the labels in front of it are free text the sender chose.
      detail: { sender_site: senderSite(summary.senderDomain), sender_verified: summary.verified, flags: summary.flags },
    });
    const flags = summary.flags;
    const synthetic = isSynthetic(env, ownerId);
    track(env, "email_received", {
      outcome: "stored",
      verified: summary.verified,
      unparsed: flags.includes("unparsed") || flags.includes("html_unparsed"),
      flagged: flags.includes("suspicious_content") || flags.includes("hidden_text_removed"),
      synthetic,
    });
    // forgery_caught has no synthetic dimension: the canary's mail is left out here.
    const forgery = synthetic ? null : forgeryReason(summary, inbox.for_domain);
    if (forgery) track(env, "forgery_caught", { reason: forgery });
  } catch (error) {
    track(env, "email_received", { outcome: error instanceof InboxBusy ? "deferred" : "store_failed", verified: false, unparsed: false, flagged: false, synthetic: isSynthetic(env, ownerId) });
    const event = error instanceof InboxBusy ? "email_deferred" : "email_store_failed";
    // A deferral is expected under a flood, not a fault: log it as a warning.
    (error instanceof InboxBusy ? console.warn : console.error)(
      event,
      JSON.stringify({ message_id: messageId, recipient_domain: recipientDomain, error: errorName(error) }),
    );
    if (r2Key) {
      try {
        await env.MAIL.delete(r2Key);
      } catch (cleanup) {
        console.error("email_orphan", JSON.stringify({ r2_key: r2Key, error: errorName(cleanup) }));
      }
    }
    // Content-free: Cloudflare records the message of an uncaught error. No `cause`, for the same reason.
    throw new Error(`inbound_transient_failure: ${errorName(error)}`);
  }
  await purgeIfGone(env, storedIn, messageId);
}
