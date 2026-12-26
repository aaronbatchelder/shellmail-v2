// src/api/v1/otp.ts
// GET /api/mail/otp: the newest code or verification link in the mailbox, waiting up to `timeout` ms (at most
// 30 s) for one. Shape: v1's openapi.json (code and link nullable), plus sender_verified.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { clock } from "../../lib/http";
import { fromFilter } from "./mail";
import { SUMMARY_COLUMNS, intParam, mailboxOf, type SummaryRow } from "./mailbox";

export const MAX_OTP_WAIT_MS = 30_000;

export async function getOtp(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const waitMs = intParam(c.req.query("timeout"), 0, 0, MAX_OTP_WAIT_MS);
  const sinceRaw = c.req.query("since");
  const since = sinceRaw === undefined || sinceRaw === "" ? null : Date.parse(sinceRaw);
  if (since !== null && Number.isNaN(since)) throw new ApiError(400, "invalid_since", "`since` must be an ISO 8601 time.", "Send since=2026-01-01T00:00:00Z or leave it out.");
  const from = fromFilter(c.req.query("from"));
  const stmt = c.env.DB
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE m.inbox_id = ?1 AND (?2 IS NULL OR m.received_at > ?2) AND ${from.sql(3, 4)} ` +
        "AND EXISTS (SELECT 1 FROM extractions e WHERE e.message_id = m.id AND e.kind IN ('code', 'link') AND e.ignored_reason IS NULL) " +
        "ORDER BY m.received_at DESC, m.rowid DESC LIMIT 1",
    )
    .bind(box.inboxId, since === null ? null : new Date(since).toISOString(), ...from.binds);
  const deadline = clock.now() + waitMs;
  for (;;) {
    const m = await stmt.first<SummaryRow>();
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
    await clock.sleep(Math.min(1000, deadline - now));
  }
}
