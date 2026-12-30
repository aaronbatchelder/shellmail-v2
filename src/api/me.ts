// src/api/me.ts — GET /v2/me: an agent token asks who it is, whether its human has approved it, and its limits.
// Nothing here is news to the agent except its owner's email, and that only masked (like poll's approved_by).
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { pendingVerifyUrl } from "./app";
import { INBOXES_PER_HOUR, PROBATION_INBOXES, agentOf, inboxCaps } from "./inboxes";
import { MAX_WAIT_S } from "../lib/http";
import { nowIso } from "../lib/time";
import { readSettings } from "../settings";
import { maskEmail } from "../start";

export async function whoAmI(c: Context<AppEnv>) {
  const p = agentOf(c);
  // Unapproved: only that it waits, and the link (the owner's decision). Its placeholder owner, its ids and
  // any email a link went to stay out.
  if (p.tier !== "verified") {
    const url = await pendingVerifyUrl(c, p.tokenId);
    return c.json({
      status: "waiting_for_approval",
      claimed: false,
      verify_url: url,
      next_step: url
        ? `Give your human, and no one else, ${url} and your user_code: the page asks them to type the code to approve this agent. Once they do, this same token works on every Sandbox route; no new token is issued.`
        : "This session can no longer be approved. Start a new one (POST /v2/start).",
    });
  }
  const row = await c.env.DB
    .prepare("SELECT o.email, o.settings_json, t.probation_until FROM tokens t JOIN owners o ON o.id = t.owner_id WHERE t.id = ?")
    .bind(p.tokenId)
    .first<{ email: string; settings_json: string | null; probation_until: string | null }>();
  const settings = readSettings(row?.settings_json);
  const probation = row?.probation_until && row.probation_until > nowIso() ? row.probation_until : null;
  const caps = inboxCaps(c.env);
  return c.json({
    status: "approved",
    claimed: true,
    profile: p.profile,
    owner: row ? maskEmail(row.email) : null,
    probation_until: probation,
    limits: {
      max_wait_s: MAX_WAIT_S,
      inbox_default_ttl: settings.default_ttl,
      inbox_max_ttl: settings.max_ttl,
      keep_allowed: settings.allow_keep,
      max_live_inboxes: probation ? Math.min(PROBATION_INBOXES, caps.live) : caps.live,
      max_inboxes_per_site: caps.site,
      site_window_days: caps.windowDays,
      inboxes_per_hour: INBOXES_PER_HOUR,
    },
    next_step: "This token is approved. Create an inbox with create_inbox (POST /v2/inboxes), then wait for the code with wait_for_code.",
  });
}
