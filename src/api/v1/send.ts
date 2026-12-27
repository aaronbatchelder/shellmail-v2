// src/api/v1/send.ts
// POST /api/mail/send and GET /api/mail/sent, through Outbound.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { domainOf, hostMatches } from "../../lib/domains";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { checkRate } from "../../lib/ratelimit";
import { newId } from "../../lib/crypto";
import { nowIso } from "../../lib/time";
import { replyHeaders, threadIdOf } from "../../lib/threads";
import { getMailer } from "../../mailer";
import { track } from "../../metrics";
import { MAX_SEND_BYTES, SEND_BURST_PER_MINUTE, globalSendCap, ownerSendCap, reserveSend, sendDisabled } from "../../outbound";
import { intParam, loadSummary, mailboxOf } from "./mailbox";

// One plain address; the TLD letters only, or punycode (xn--...).
const RECIPIENT = /^[^\s@,;<>"()\[\]\\]{1,64}@[a-z0-9.-]{1,253}\.(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
// C0 and C1 controls (NUL, tab, CR, LF, NEL ...), DEL, and the Unicode line and paragraph separators: none
// belongs in a header, and some mail software ends a header line at them.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const bad = (field: string, why: string, next: string) => new ApiError(400, "invalid_field", `${field}: ${why}`, next, { field });

function text(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(field, "must be a string", `Send ${field} as a string.`);
  return v;
}

// Outcomes counted in metrics (v1_send). Validation refusals are not counted.
type SendResult = "sent" | "failed" | "quota" | "owner_cap" | "global_cap" | "burst" | "suspended" | "disabled";

export async function sendMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const count = (result: SendResult, reply: boolean) => track(c.env, "v1_send", { result, reply });
  if (sendDisabled(c.env)) {
    count("disabled", false);
    throw new ApiError(503, "sending_disabled", "Sending is turned off on this server for now.", "Try again later.");
  }
  const mailer = getMailer(c.env); // fails fast (503) when sending is not configured
  const token = (await c.env.DB.prepare("SELECT send_quota_daily, send_suspended_at FROM tokens WHERE id = ?").bind(box.tokenId).first<{ send_quota_daily: number | null; send_suspended_at: string | null }>())!;
  if (token.send_suspended_at) {
    count("suspended", false);
    throw new ApiError(403, "send_suspended", "Sending is suspended for this address after repeated bounces or complaints.", "Ask the operator of this ShellMail server to review it.");
  }
  const body = await readBody(c);
  const replyToId = text(body.reply_to_id, "reply_to_id");
  const original = replyToId ? await loadSummary(c, box, replyToId) : null;
  const reply = original !== null;

  const to = (text(body.to, "to") ?? original?.from_address ?? null)?.trim().toLowerCase() ?? null;
  // domainOf checks the domain as a host name, which RECIPIENT alone does not (".x.com", "-a.com").
  const toDomain = to ? domainOf(to) : null;
  if (!to || !toDomain || CONTROL.test(to) || !RECIPIENT.test(to)) throw bad("to", "must be one email address", 'Send {"to": "user@example.com", ...}.');
  // Mail to this server's own domains would come straight back in: a loop, and a way round the quotas.
  if ([c.env.DOMAIN, c.env.TRY_DOMAIN].some((d) => d && hostMatches(toDomain, d.trim().toLowerCase()))) {
    throw bad("to", "cannot be an address on this ShellMail server", "Send to an address elsewhere.");
  }
  const subject = text(body.subject, "subject") ?? (original ? `Re: ${(original.subject ?? "").replace(/^re:\s*/i, "")}` : null);
  if (!subject || CONTROL.test(subject) || subject.length > 998) throw bad("subject", "must be one line of at most 998 characters", "Send a subject.");
  // v1's openapi.json: to, subject and body_text are required; body_html is optional.
  const bodyText = text(body.body_text, "body_text");
  const bodyHtml = text(body.body_html, "body_html");
  if (bodyText === null) throw bad("body_text", "is required", 'Send {"body_text": "..."}; body_html is optional.');
  if (new TextEncoder().encode(bodyText + (bodyHtml ?? "") + subject).byteLength > MAX_SEND_BYTES) {
    throw new ApiError(413, "too_large", `The email is larger than ${MAX_SEND_BYTES / 1024} KB.`, "Send a shorter email.");
  }

  try {
    await checkRate(c.env.DB, `send-burst:${box.tokenId}`, SEND_BURST_PER_MINUTE, 60_000);
  } catch (error) {
    count("burst", reply);
    throw error;
  }
  const id = newId("snt");
  const messageId = `<${id}@${c.env.DOMAIN}>`;
  const { inReplyTo, references } = original
    ? replyHeaders({ messageId: original.message_id_header, inReplyTo: original.in_reply_to, references: original.references_header })
    : { inReplyTo: null, references: null };
  const threadId = original?.thread_id ?? (await threadIdOf({ messageId }, id));
  const quota = token.send_quota_daily ?? 0;
  const refused = await reserveSend(
    c.env.DB,
    { id, tokenId: box.tokenId, ownerId: box.ownerId, inboxId: box.inboxId, to, subject, text: bodyText, html: bodyHtml, messageId, inReplyTo, replyToEmail: original?.id ?? null, threadId, now: nowIso() },
    { quota, ownerCap: ownerSendCap(c.env), globalCap: globalSendCap(c.env) },
  );
  if (refused) {
    count(refused, reply);
    if (refused === "quota") {
      throw new ApiError(429, "send_quota_exceeded", `This address may send ${quota} emails per 24 hours.`, "Wait until earlier sends are more than 24 hours old.", { daily_limit: quota });
    }
    throw new ApiError(429, "send_capacity_reached", "This server has sent as much mail as it can for now.", "Try again in a few hours.");
  }
  let providerId: string | null;
  try {
    ({ providerId } = await mailer.send({
      from: box.address,
      to,
      subject,
      text: bodyText,
      ...(bodyHtml !== null && { html: bodyHtml }),
      headers: { "Message-ID": messageId, ...(inReplyTo && { "In-Reply-To": inReplyTo }), ...(references && { References: references }) },
    }));
  } catch (error) {
    // Still counted against the quota (see reserveSend), but not shown as sent. The provider's error is the
    // one the caller gets, whatever happens to this update.
    await c.env.DB.prepare("UPDATE sent_messages SET status = 'failed' WHERE id = ?").bind(id).run().catch(() => undefined);
    count("failed", reply);
    throw error;
  }
  // The provider has the mail: it is sent, whether or not this is recorded. A failure here leaves the row
  // pending (still counted); it is logged, not returned, so the caller doesn't send it again.
  try {
    await c.env.DB.prepare("UPDATE sent_messages SET status = 'sent', provider_id = ? WHERE id = ?").bind(providerId, id).run();
  } catch (error) {
    console.error("sent_update_failed", JSON.stringify({ id, error: error instanceof Error ? error.name : typeof error }));
  }
  count("sent", reply);
  c.set("auditTarget", id);
  c.set("auditDetail", { to_domain: toDomain, reply });
  // 201, as in v1's openapi.json.
  return c.json({ ok: true, id, message_id: messageId }, 201);
}

export const SENT_COLUMNS = "id, to_address, subject, body_text, body_html, message_id_header, in_reply_to, reply_to_email, thread_id, status, created_at";

export interface SentRow {
  id: string;
  to_address: string;
  subject: string;
  body_text: string | null;
  body_html: string | null;
  message_id_header: string;
  in_reply_to: string | null;
  reply_to_email: string | null;
  thread_id: string | null;
  status: string;
  created_at: string;
}

export const sentView = (s: SentRow) => ({
  id: s.id,
  to_addr: s.to_address,
  subject: s.subject,
  body_text: s.body_text,
  body_html: s.body_html,
  // v1's SentEmailSummary calls the send time received_at; sent_at is the same time.
  received_at: s.created_at,
  sent_at: s.created_at,
  message_id: s.message_id_header,
  reply_to_id: s.reply_to_email,
  thread_id: s.thread_id,
  status: s.status,
});

export async function listSent(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 50, 1, 100);
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const [rows, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${SENT_COLUMNS} FROM sent_messages WHERE inbox_id = ? AND status != 'failed' ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).bind(box.inboxId, limit, offset),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM sent_messages WHERE inbox_id = ? AND status != 'failed'").bind(box.inboxId),
  ]);
  return c.json({ address: box.address, sent_count: (total!.results[0] as { n: number }).n, emails: (rows!.results as SentRow[]).map(sentView) });
}
