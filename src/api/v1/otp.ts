// src/api/v1/otp.ts
// GET /api/mail/otp: the newest code or verification link in the mailbox, waiting up to `timeout` ms (at most
// 30 s) for one. Shape: v1's openapi.json (code and link nullable), plus sender_verified.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { clock } from "../../lib/http";
import { nowIso } from "../../lib/time";
import { senderSite } from "../../lib/domains";
import { pollDelay } from "../inboxes";
import { fromFilter } from "./mail";
import { SUMMARY_COLUMNS, intParam, mailboxOf, type SummaryRow } from "./mailbox";

export const MAX_OTP_WAIT_MS = 30_000;
// What one poll looks at: the newest OTP_WINDOW_MESSAGES messages (after `since`, or received in the last
// OTP_WINDOW_MS when there is no since), so a poll costs the same however much mail the mailbox holds.
export const OTP_WINDOW_MESSAGES = 50;
export const OTP_WINDOW_MS = 24 * 3_600_000;

export async function getOtp(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const waitMs = intParam(c.req.query("timeout"), 0, 0, MAX_OTP_WAIT_MS);
  const sinceRaw = c.req.query("since");
  const since = sinceRaw === undefined || sinceRaw === "" ? null : Date.parse(sinceRaw);
  if (since !== null && Number.isNaN(since)) throw new ApiError(400, "invalid_since", "`since` must be an ISO 8601 time.", "Send since=2026-01-01T00:00:00Z or leave it out.");
  const fromRaw = c.req.query("from")?.trim().toLowerCase() ?? "";
  const from = fromFilter(fromRaw);
  // With from, only mail whose sender v2 verified, on the site asked for: an agent waiting for "github.com"
  // gets a code from GitHub or nothing. Without from, v1's behaviour (any sender; sender_verified says which).
  const site = fromRaw ? senderSite(fromRaw.includes("@") ? fromRaw.slice(fromRaw.lastIndexOf("@") + 1) : fromRaw) : null;
  const after = new Date(since ?? clock.now() - OTP_WINDOW_MS).toISOString();
  // Each poll also checks, in the same statement, that the token is still live and Full and still holds the
  // address: a token revoked, lowered or replaced during a wait gets nothing that arrives after.
  const stmt = c.env.DB
    .prepare(
      "SELECT t.revoked_at IS NULL AS token_live, t.profile, " +
        "EXISTS (SELECT 1 FROM inboxes i WHERE i.id = ?1 AND i.assigned_token = ?6 AND i.deleted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > ?7)) AS box_ok, x.* " +
        "FROM tokens t LEFT JOIN (" +
        `SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE m.id IN (` +
        `SELECT m.id FROM messages m WHERE m.inbox_id = ?1 AND m.received_at > ?2 AND ${from.sql(3, 4)} ` +
        "AND (?5 IS NULL OR (m.sender_verified = 1 AND m.sender_site = ?5)) " +
        `ORDER BY m.received_at DESC, m.rowid DESC LIMIT ${OTP_WINDOW_MESSAGES}) ` +
        "AND EXISTS (SELECT 1 FROM extractions e WHERE e.message_id = m.id AND e.kind IN ('code', 'link') AND e.ignored_reason IS NULL) " +
        "ORDER BY m.received_at DESC, m.rowid DESC LIMIT 1) x ON 1 WHERE t.id = ?6",
    )
    .bind(box.inboxId, after, ...from.binds, site, box.tokenId, nowIso());
  const started = clock.now();
  const deadline = started + waitMs;
  for (;;) {
    const row = await stmt.first<{ token_live: number; profile: string; box_ok: number } & (SummaryRow | { [K in keyof SummaryRow]: null })>();
    if (!row?.token_live) throw new ApiError(401, "unauthorized", "Missing or invalid credentials.", "Send Authorization: Bearer <token>.");
    if (row.profile !== "full") {
      throw new ApiError(403, "not_in_profile", `This tool needs the full profile; this token has ${row.profile}.`, "Ask your owner to change this token's profile.", { required_profile: "full" });
    }
    if (!row.box_ok) {
      throw new ApiError(409, "no_v1_address", "This token has no ShellMail address.", "Ask your owner for a Full token with an address (POST /v2/tokens with profile full).");
    }
    const m = row.id === null ? null : (row as SummaryRow);
    if (m) {
      c.set("auditDetail", { email_id: m.id });
      return c.json({
        found: true,
        code: m.otp_code,
        from: m.from_address,
        subject: m.subject ?? "",
        email_id: m.id,
        received_at: m.received_at,
        link: m.otp_link,
        sender_verified: m.sender_verified === 1,
      });
    }
    const now = clock.now();
    if (now >= deadline) return c.json({ found: false, code: null, link: null });
    await clock.sleep(Math.min(pollDelay(now - started), deadline - now));
  }
}
