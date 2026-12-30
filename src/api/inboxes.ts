import type { Context } from "hono";
import type { AppEnv } from "./app";
import { CLIENT_HEADER, clientOf } from "../client";
import type { Env } from "../env";
import { newAddress } from "../lib/addresses";
import { newId, sha256Hex } from "../lib/crypto";
import { baseDomain, normalizeDomain, registrableHost, senderSite } from "../lib/domains";
import { ApiError } from "../lib/errors";
import { MAX_WAIT_S, clampWait, clock, readBody } from "../lib/http";
import { HOUR, checkRate } from "../lib/ratelimit";
import { isoIn, nowIso, parseTtl } from "../lib/time";
import { isSynthetic, metricsEnabled, track } from "../metrics";
import { UNAUTHORIZED_NEXT_STEP } from "../policy";
import { findOptout } from "../optout";
import { purgeInbox } from "../purge";
import { noMailWarning } from "../site-signal";
import { readSettings } from "../settings";
import { sandboxView, withheldView, type ExtractionRow, type MessageRow } from "./views";

export interface InboxRow {
  id: string;
  owner_id: string;
  address: string;
  for_domain: string | null;
  // 1 when the agent opted out of `for` (codes from any verified sender count). Inboxes from before `for` was
  // required have it set by migration 0012.
  any_sender: number;
  keep: number;
  expires_at: string | null;
  created_at: string;
}

export const INBOX_ID = /^ibx_[a-z2-7]{16}$/;
const INBOX_COLUMNS = "id, owner_id, address, for_domain, any_sender, keep, expires_at, created_at";
// The inboxes a token may see: its owner's, and created by or assigned to it. Binds: owner, token, token.
const IN_SCOPE = "owner_id = ? AND (created_by_token = ? OR assigned_token = ?) AND deleted_at IS NULL";

export function agentOf(c: Context<AppEnv>) {
  const p = c.get("principal");
  if (p.kind !== "agent") throw new Error("guard should have required an agent token");
  return p;
}

const inboxNotFound = () => new ApiError(404, "not_found", "No inbox with that id for this token.", "List your inboxes, or create one with create_inbox.");
const inboxExpired = (at: string) => new ApiError(410, "inbox_expired", `This inbox expired at ${at}.`, "Create a new inbox with create_inbox.", { expired_at: at });

// Anything the token may not see is a 404, so it can't learn whether another's inbox exists.
export async function loadInbox(c: Context<AppEnv>, id: string, opts: { allowExpired?: boolean } = {}): Promise<InboxRow> {
  const p = agentOf(c);
  const row = INBOX_ID.test(id)
    ? await c.env.DB
        .prepare(`SELECT ${INBOX_COLUMNS} FROM inboxes WHERE id = ? AND ${IN_SCOPE}`)
        .bind(id, p.ownerId, p.tokenId, p.tokenId)
        .first<InboxRow>()
    : null;
  if (!row) throw inboxNotFound();
  if (!opts.allowExpired && row.expires_at && row.expires_at <= nowIso()) throw inboxExpired(row.expires_at);
  return row;
}

// The hard ceiling on live inboxes per owner, whatever LIVE_INBOX_CAP says. Listing returns at most this many.
export const MAX_ACTIVE_INBOXES_PER_OWNER = 500;
export const INBOXES_PER_HOUR = 60; // per token
const ADDRESS_ATTEMPTS = 4; // the first draw and three retries

const DEFAULT_SITE_INBOX_CAP = 2;
const DEFAULT_SITE_WINDOW_DAYS = 30;
const MAX_SITE_WINDOW_DAYS = 365;
const DEFAULT_LIVE_INBOX_CAP = 10;
const DAY_MS = 86_400_000;

// A whole number of at least min, held to max; anything else is the default.
function intVar(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw?.trim() || NaN);
  return Number.isInteger(n) && n >= min ? Math.min(n, max) : fallback;
}

export interface InboxCaps {
  site: number; // inboxes per site per window
  windowDays: number;
  live: number; // live inboxes per owner
}

export function inboxCaps(env: Env): InboxCaps {
  return {
    site: intVar(env.SITE_INBOX_CAP, DEFAULT_SITE_INBOX_CAP, 1, MAX_ACTIVE_INBOXES_PER_OWNER),
    windowDays: intVar(env.SITE_INBOX_WINDOW_DAYS, DEFAULT_SITE_WINDOW_DAYS, 1, MAX_SITE_WINDOW_DAYS),
    live: intVar(env.LIVE_INBOX_CAP, DEFAULT_LIVE_INBOX_CAP, 1, MAX_ACTIVE_INBOXES_PER_OWNER),
  };
}

const view = (i: InboxRow) => ({
  inbox_id: i.id,
  address: i.address,
  for_domain: i.for_domain,
  any_sender: isAnySender(i),
  expires_at: i.expires_at,
  created_at: i.created_at,
});

// Opted out of `for`. An inbox from before migration 0012 without a site counts as one too.
const isAnySender = (i: Pick<InboxRow, "any_sender" | "for_domain">) => i.any_sender === 1 || i.for_domain === null;

// A bare public suffix (co.uk, vercel.app) is not a site: anchoring on it would trust every tenant.
function toSite(value: unknown): string | null {
  const host = typeof value === "string" ? normalizeDomain(value) : null;
  return host && registrableHost(host);
}

function parseSite(value: unknown): string {
  const site = toSite(value);
  if (!site) throw new ApiError(400, "invalid_domain", "`for` must be a site domain or URL, like acme.com.", "Pass the site you are signing up for.");
  return site;
}

// An agent added to an existing account by a sign-in link (src/api/go.ts) holds at most this many live
// inboxes until its owner confirms it from the notice, or for 24 hours.
export const PROBATION_INBOXES = 3;

const LIVE = "deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?8)";
// The owner's inboxes for this site (site_key ?12, NULL for any_sender) created in the window (since ?13), deleted
// and expired ones included, read off idx_inboxes_owner_site.
const SITE_COUNT = "(SELECT COUNT(*) FROM inboxes WHERE owner_id = ?2 AND site_key IS ?12 AND created_at > ?13)";

// Inserts the inbox under a fresh random address. Every cap (the owner's live inboxes, the owner's inboxes for
// this site in the window, and a probated token's live inboxes) is a condition of the INSERT itself: SQLite runs
// one statement at a time, so parallel requests cannot all slip under a cap. When nothing was inserted, a second
// read says which cap it was.
// The clock is read again on every attempt: a retry after whichCap found no cap reached (an inbox expired, left
// the window or a probation ended in between) must see the time that made room.
async function insertInbox(c: Context<AppEnv>, tokenId: string, inbox: Omit<InboxRow, "address" | "created_at">, siteKey: string | null): Promise<InboxRow> {
  const caps = inboxCaps(c.env);
  for (let attempt = 0; attempt < ADDRESS_ATTEMPTS; attempt++) {
    const nowMs = Date.now();
    const since = new Date(nowMs - caps.windowDays * DAY_MS).toISOString();
    const row: InboxRow = { ...inbox, created_at: new Date(nowMs).toISOString(), address: newAddress(c.env.DOMAIN) };
    try {
      const res = await c.env.DB
        .prepare(
          "INSERT INTO inboxes (id, owner_id, created_by_token, address, for_domain, any_sender, keep, expires_at, created_at, site_key) " +
            `SELECT ?1, ?2, ?3, ?4, ?5, ?11, ?6, ?7, ?8, ?12 WHERE (SELECT COUNT(*) FROM inboxes WHERE owner_id = ?2 AND ${LIVE}) < ?9 ` +
            `AND ${SITE_COUNT} < ?14 ` +
            "AND (NOT EXISTS (SELECT 1 FROM tokens WHERE id = ?3 AND probation_until > ?8) " +
            `OR (SELECT COUNT(*) FROM inboxes WHERE (created_by_token = ?3 OR assigned_token = ?3) AND ${LIVE}) < ?10)`,
        )
        .bind(
          row.id, row.owner_id, tokenId, row.address, row.for_domain, row.keep, row.expires_at, row.created_at,
          caps.live, PROBATION_INBOXES, row.any_sender, siteKey, since, caps.site,
        )
        .run();
      if (res.meta.changes) return row;
      await whichCap(c, tokenId, row.owner_id, siteKey, caps);
      // None is reached any more (an inbox expired or was deleted in between): try again.
    } catch (error) {
      // Deleted inboxes keep their row (and removed rows their address, migration 0016), so an old address is
      // never handed out again.
      if (!(error instanceof Error && error.message.includes("UNIQUE constraint failed: inboxes.address"))) throw error;
    }
  }
  throw new ApiError(503, "address_unavailable", "Could not allocate an address.", "Try again.");
}

const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

function waitInWords(seconds: number): string {
  const hours = Math.ceil(seconds / 3600);
  if (hours <= 48) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return days(Math.ceil(seconds / 86_400));
}

// Throws the refusal for the cap the owner or token has reached, if any. The site cap is named first: its
// next step (reuse the inbox you have) is the most useful.
async function whichCap(c: Context<AppEnv>, tokenId: string, ownerId: string, siteKey: string | null, caps: InboxCaps): Promise<void> {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const since = new Date(nowMs - caps.windowDays * DAY_MS).toISOString();
  const counts = await c.env.DB
    .prepare(
      "SELECT (SELECT COUNT(*) FROM inboxes WHERE owner_id = ?1 AND site_key IS ?2 AND created_at > ?3) AS site_n, " +
        "(SELECT COUNT(*) FROM inboxes WHERE owner_id = ?1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?4)) AS live_n",
    )
    .bind(ownerId, siteKey, since, now)
    .first<{ site_n: number; live_n: number }>();
  const siteN = counts?.site_n ?? 0;
  if (siteN >= caps.site) {
    // The window has room again once the inbox at position site_n - cap (oldest first) leaves it: the oldest
    // one, unless the cap was lowered.
    const leaving = await c.env.DB
      .prepare("SELECT created_at FROM inboxes WHERE owner_id = ? AND site_key IS ? AND created_at > ? ORDER BY created_at LIMIT 1 OFFSET ?")
      .bind(ownerId, siteKey, since, siteN - caps.site)
      .first<{ created_at: string }>();
    const freesAt = (leaving ? Date.parse(leaving.created_at) : nowMs) + caps.windowDays * DAY_MS;
    const seconds = Math.max(1, Math.ceil((freesAt - nowMs) / 1000));
    refused(c, "site_cap", siteKey);
    const what = siteKey ? `inboxes for ${siteKey}` : "any_sender inboxes (not bound to a site)";
    const which = siteKey ? `the inbox you already have for ${siteKey}` : "an any_sender inbox you already have";
    throw new ApiError(
      429,
      "site_cap_reached",
      `This owner already created ${siteN} ${what} in the last ${days(caps.windowDays)}, and ${caps.site} is the most allowed. Deleted and expired inboxes count too.`,
      `Reuse ${which} instead of creating another: list_inboxes (GET /v2/inboxes) shows the live ones, and wait_for_code works on it again. ` +
        `For a site you will come back to, create the inbox with keep: true (if your owner allows it) so it does not expire. ` +
        `A new one is possible in ${waitInWords(seconds)}.`,
      { retry_after_s: seconds },
    );
  }
  await checkProbation(c, tokenId);
  const liveN = counts?.live_n ?? 0;
  if (liveN >= caps.live) {
    refused(c, "live_cap", siteKey);
    throw new ApiError(
      429,
      "inbox_cap_reached",
      `This owner already has ${liveN} live inboxes, and ${caps.live} is the most allowed at once.`,
      "Delete an inbox you no longer need (delete_inbox, DELETE /v2/inboxes/{id}), or wait for one to expire, then try again.",
    );
  }
}

function refused(c: Context<AppEnv>, reason: "site_cap" | "live_cap" | "site_opted_out", siteKey: string | null): void {
  const p = agentOf(c);
  track(c.env, "inbox_refused", {
    reason,
    anchored: siteKey !== null,
    synthetic: isSynthetic(c.env, p.ownerId),
    client: clientOf(c.req.header(CLIENT_HEADER)),
  });
}

async function checkProbation(c: Context<AppEnv>, tokenId: string): Promise<void> {
  const now = nowIso();
  const row = await c.env.DB
    .prepare(
      "SELECT (SELECT COUNT(*) FROM inboxes WHERE (created_by_token = ?1 OR assigned_token = ?1) AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)) AS live " +
        "FROM tokens WHERE id = ?1 AND probation_until > ?2",
    )
    .bind(tokenId, now)
    .first<{ live: number }>();
  if (row && row.live >= PROBATION_INBOXES) {
    throw new ApiError(
      403,
      "probation_limit",
      `This agent was added to its owner's account less than 24 hours ago and may hold ${PROBATION_INBOXES} inboxes until the owner confirms it.`,
      "Delete an inbox you no longer need, or ask your human to confirm this agent from the email ShellMail sent them.",
    );
  }
}

export async function createInbox(c: Context<AppEnv>) {
  const p = agentOf(c);
  const body = await readBody(c, false);
  const owner = await c.env.DB.prepare("SELECT settings_json FROM owners WHERE id = ?").bind(p.ownerId).first<{ settings_json: string | null }>();
  const settings = readSettings(owner?.settings_json);

  const forDomain = body.for === undefined || body.for === null ? null : parseSite(body.for);
  if (body.any_sender !== undefined && body.any_sender !== null && typeof body.any_sender !== "boolean") {
    throw new ApiError(400, "invalid_any_sender", "`any_sender` must be true or false.", 'Leave any_sender out and pass the site you are signing up for, like {"for": "github.com"}.');
  }
  const anySender = body.any_sender === true;
  if (anySender && forDomain) {
    throw new ApiError(400, "invalid_any_sender", "Pass `for` or `any_sender`, not both.", "Keep `for` and leave any_sender out: codes then count only from that site.");
  }
  // Binding to a site is the default: an unbound inbox would hand over a code from any verified sender.
  if (!forDomain && !anySender) {
    throw new ApiError(
      400,
      "for_required",
      "Say which site this inbox is for with `for`: only that site's verified mail will count.",
      'Pass the site you are signing up for, like {"for": "github.com"}. Only if you truly cannot know the site, pass {"any_sender": true} (discouraged: then a code from any verified sender counts).',
    );
  }

  if (body.keep !== undefined && body.keep !== null && typeof body.keep !== "boolean") {
    throw new ApiError(400, "invalid_keep", "`keep` must be true or false.", "Send keep as a JSON boolean, or leave it out.");
  }
  const keep = body.keep === true;
  if (keep && !settings.allow_keep) {
    throw new ApiError(403, "keep_not_allowed", "Your owner does not allow persistent inboxes.", "Create a normal inbox, or ask your owner to allow keep.");
  }
  // A ttl sent with keep is still checked for form, then ignored.
  const ttl = body.ttl ?? settings.default_ttl;
  const ttlMs = typeof ttl === "string" ? parseTtl(ttl) : null;
  if (ttlMs === null) throw new ApiError(400, "invalid_ttl", "`ttl` must look like 30m, 2h or 7d.", "Fix ttl or leave it out for the default.");
  let expiresAt: string | null = null;
  if (!keep) {
    if (ttlMs > parseTtl(settings.max_ttl)!) {
      throw new ApiError(400, "ttl_too_long", `The longest allowed ttl is ${settings.max_ttl}.`, `Use a ttl up to ${settings.max_ttl}.`, { max_ttl: settings.max_ttl });
    }
    expiresAt = isoIn(ttlMs);
  }

  const siteKey = forDomain && baseDomain(forDomain);
  // A site that asked not to get ShellMail addresses (src/optout.ts). Inboxes made for it before keep working.
  if (siteKey && (await findOptout(c.env.DB, siteKey))) {
    refused(c, "site_opted_out", siteKey);
    throw new ApiError(
      403,
      "site_opted_out",
      `${siteKey} has asked not to receive ShellMail addresses, so ShellMail does not create inboxes for it.`,
      "Do not use ShellMail for this site. Ask your human to sign up with their own email address instead.",
    );
  }

  await checkRate(c.env.DB, `inbox:${p.tokenId}`, INBOXES_PER_HOUR, HOUR);
  const row = await insertInbox(c, p.tokenId, {
    id: newId("ibx"),
    owner_id: p.ownerId,
    for_domain: forDomain,
    any_sender: anySender ? 1 : 0,
    keep: keep ? 1 : 0,
    expires_at: expiresAt,
  }, siteKey);
  const client = clientOf(c.req.header(CLIENT_HEADER));
  const synthetic = isSynthetic(c.env, p.ownerId);
  track(c.env, "inbox_created", { anchored: forDomain !== null, keep, synthetic, client });
  // The owner's first inbox ever: the request that sets the mark counts it, so concurrent ones count it once.
  // Only the day is stored (migration 0020). After the response. The canary is left out of the funnel.
  if (metricsEnabled(c.env) && !synthetic) c.executionCtx.waitUntil(
    c.env.DB.prepare("UPDATE owners SET first_inbox_at = ? WHERE id = ? AND first_inbox_at IS NULL")
      .bind(`${row.created_at.slice(0, 10)}T00:00:00.000Z`, p.ownerId)
      .run()
      .then((r) => { if (r.meta.changes === 1) track(c.env, "first_inbox", { client }); }, () => undefined),
  );
  c.set("auditTarget", row.id);
  // A site whose recent inboxes mostly got no mail from it may be refusing ShellMail addresses (src/site-signal.ts).
  const warning = siteKey ? await noMailWarning(c.env, siteKey) : null;
  return c.json({ ...view(row), ...(warning ? { warning } : {}) }, 201);
}

export async function listInboxes(c: Context<AppEnv>) {
  const p = agentOf(c);
  const rows = await c.env.DB
    .prepare(`SELECT ${INBOX_COLUMNS} FROM inboxes WHERE ${IN_SCOPE} AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT ?`)
    .bind(p.ownerId, p.tokenId, p.tokenId, nowIso(), MAX_ACTIVE_INBOXES_PER_OWNER)
    .all<InboxRow>();
  return c.json({ inboxes: rows.results.map(view) });
}

export async function deleteInbox(c: Context<AppEnv>) {
  const inbox = await loadInbox(c, c.req.param("id")!, { allowExpired: true });
  await purgeInbox(c.env, inbox.id);
  return c.json({ deleted: true });
}

const MESSAGE_LIMIT = 200;
const MAX_IGNORED_LISTED = 20;

// The trust rule of senderProblem, in SQL: verified, and from the anchor's site when there is one (?5, or
// null). The two must agree exactly, or rows that only SQL admits could fill a LIMIT window.
// An any_sender inbox (or one from before migration 0012 without a site) never trusts mail from a site that opted
// out of ShellMail (src/optout.ts), whenever it arrived: it is withheld like another domain's. Inboxes made for
// the site itself before it opted out keep working.
const OPTED_OUT = "((i.any_sender = 1 OR i.for_domain IS NULL) AND EXISTS (SELECT 1 FROM site_optouts so WHERE so.site = m.sender_site))";
const TRUSTED = `(m.sender_verified = 1 AND (?5 IS NULL OR m.sender_site IS ?5) AND NOT ${OPTED_OUT})`;

// Everything one poll needs, as one statement, so a long wait stays within D1's per-request query limit.
// No rows: the inbox is gone or out of scope. An inbox with no mail is one row with a null id.
// Codes and links are loaded only for trusted mail. has_extraction (whether to report an ignored message) also
// counts verification-like links set aside as another domain's (rank above 0); their URLs are never loaded. Binds: inbox, owner, token, limit, site, after (a rowid or
// null), trustedOnly (0 or 1), freshOnly (0 or 1: only mail that arrived after the latest delivered message).
// Without an anchor (no site) any verified sender counts as trusted. last_delivered is the rowid of the inbox's
// latest message whose codes or links were handed over (0 if none): nothing before it is handed over again.
const pollSql = (order: string) =>
  "WITH ld AS (SELECT COALESCE(MAX(rowid), 0) AS n FROM messages WHERE inbox_id = ?1 AND delivered_at IS NOT NULL) " +
  "SELECT i.expires_at, ld.n AS last_delivered, EXISTS (SELECT 1 FROM tokens t WHERE t.id = ?3 AND t.revoked_at IS NULL) AS token_ok, " +
  "m.id, m.rowid AS arrival, m.received_at, m.from_address, m.sender_domain, m.sender_site, m.sender_verified, m.subject, m.flags_json, m.ignored_reported_at, " +
  `m.requested, m.delivered_at, m.held_reason, ${OPTED_OUT} AS sender_opted_out, ` +
  "EXISTS (SELECT 1 FROM extractions e WHERE e.message_id = m.id AND (e.ignored_reason IS NULL OR (e.ignored_reason = 'other_domain' AND e.rank > 0))) AS has_extraction, " +
  `CASE WHEN ${TRUSTED} THEN (SELECT json_group_array(json_object('kind', e.kind, 'value', e.value, 'rank', e.rank, 'seq', e.rowid)) ` +
  "FROM extractions e WHERE e.message_id = m.id AND e.ignored_reason IS NULL) END AS extractions " +
  // Rowids follow arrival order, which received_at (stamped before the message is stored) may not.
  // Filters on messages sit in the join, ahead of the LIMIT, so that matching none still returns the inbox row.
  "FROM inboxes i CROSS JOIN ld LEFT JOIN messages m ON m.inbox_id = i.id AND (?6 IS NULL OR m.rowid > ?6) AND (?8 = 0 OR m.rowid > ld.n) " +
  // 'unparsed' also matches the html_unparsed flag.
  `AND (?7 = 0 OR (${TRUSTED} AND instr(m.flags_json, 'unparsed') = 0)) ` +
  "WHERE i.id = ?1 AND i.owner_id = ?2 AND (i.created_by_token = ?3 OR i.assigned_token = ?3) AND i.deleted_at IS NULL " +
  `ORDER BY ${order} LIMIT ?4`;

const NEWEST = "m.received_at DESC, m.rowid DESC";
// For wait_for_code. Trusted mail sorts first (with no anchor TRUSTED reduces to sender_verified = 1),
// so a flood of junk can never push the real code out of the LIMIT window.
const POLL_TRUSTED_FIRST = pollSql(`${TRUSTED} DESC, ${NEWEST}`);
// For list_emails: plain newest first, read off the (inbox_id, received_at) index.
const POLL_NEWEST = pollSql(NEWEST);
// For list_emails with `after`: the oldest arrivals past the cursor, so that paging forward skips nothing.
const POLL_NEXT = pollSql("m.rowid ASC");

type PolledMessage = MessageRow & {
  arrival: number;
  has_extraction: number;
  extractions: string | null;
  requested: number | null;
  delivered_at: string | null;
  held_reason: string | null;
  sender_opted_out: number;
  last_delivered: number;
};
type PollRow = { expires_at: string | null; token_ok: number } & (PolledMessage | (Omit<PolledMessage, "id"> & { id: null }));

async function poll(
  c: Context<AppEnv>,
  inboxId: string,
  site: string | null,
  { sql = POLL_TRUSTED_FIRST, limit = MESSAGE_LIMIT, afterRow = null as number | null, trustedOnly = false, freshOnly = false } = {},
): Promise<PolledMessage[]> {
  const p = agentOf(c);
  const { results } = await c.env.DB
    .prepare(sql)
    .bind(inboxId, p.ownerId, p.tokenId, limit, site, afterRow, trustedOnly ? 1 : 0, freshOnly ? 1 : 0)
    .all<PollRow>();
  const inbox = results[0];
  if (!inbox) throw inboxNotFound();
  if (!inbox.token_ok) throw new ApiError(401, "unauthorized", "Missing or invalid credentials.", UNAUTHORIZED_NEXT_STEP);
  if (inbox.expires_at && inbox.expires_at <= nowIso()) throw inboxExpired(inbox.expires_at);
  return results.filter((r): r is PollRow & PolledMessage => r.id !== null);
}

function extractionsOf(m: PolledMessage): ExtractionRow[] {
  const rows = JSON.parse(m.extractions ?? "[]") as (ExtractionRow & { rank: number; seq: number })[];
  return rows.sort((a, b) => b.rank - a.rank || a.seq - b.seq);
}

// Marks messages as reported and returns the ids this call marked, so concurrent calls report each once.
// The mark is made before the response is delivered, so a 409 or 422 lost on the way is not repeated.
async function claimReports(db: D1Database, ids: string[]): Promise<Set<string>> {
  const { results } = await db
    .prepare("UPDATE messages SET ignored_reported_at = ?1 WHERE ignored_reported_at IS NULL AND id IN (SELECT value FROM json_each(?2)) RETURNING id")
    .bind(nowIso(), JSON.stringify(ids))
    .all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

// Marks messages as delivered and returns the ids this call marked: concurrent calls hand each one over once.
// The mark is made before the response is sent, so a response lost on the way is not repeated: the agent asks
// the site to resend instead.
// Never one older than the inbox's latest delivered message: a call racing another cannot hand over an older
// code after a newer one.
export async function claimDelivery(db: D1Database, inboxId: string, ids: string[]): Promise<Set<string>> {
  const { results } = await db
    .prepare(
      "UPDATE messages SET delivered_at = ?1 WHERE delivered_at IS NULL AND inbox_id = ?3 AND id IN (SELECT value FROM json_each(?2)) " +
        "AND rowid > (SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE inbox_id = ?3 AND delivered_at IS NOT NULL) RETURNING id",
    )
    .bind(nowIso(), JSON.stringify(ids), inboxId)
    .all<{ id: string }>();
  return new Set(results.map((r) => r.id));
}

// The start of a wait opens the window in which arriving mail counts as asked for (CODE_GRACE_MINUTES).
async function markWaiting(db: D1Database, inboxId: string, at: string): Promise<void> {
  await db.prepare("UPDATE inboxes SET last_wait_at = ?2 WHERE id = ?1").bind(inboxId, at).run();
}

// Mail counts as asked for if it arrived within the window after the inbox was created or the agent last waited
// (decided at arrival; mail stored before migration 0013 reads as 0, never asked for), or while this call was
// waiting.
const requested = (m: PolledMessage, callStart: string) => m.requested === 1 || m.received_at >= callStart;

// Why a trusted message's codes and links are not in this response, if they are not. Held mail (approving a
// device, a sign-in, an app's access or an account change; src/inbound/holds.ts) is for the owner only.
type CodeWithheld = "held_for_owner" | "already_delivered" | "superseded" | "arrived_unrequested";
function codeWithheld(m: PolledMessage, callStart: string): CodeWithheld | null {
  if (m.held_reason) return "held_for_owner";
  if (m.delivered_at) return "already_delivered";
  if (m.arrival <= m.last_delivered) return "superseded";
  return requested(m, callStart) ? null : "arrived_unrequested";
}

// Poll every second at first, then less often: a 50s wait is 28 polls.
const pollDelay = (elapsedMs: number) => (elapsedMs < 10_000 ? 1000 : elapsedMs < 30_000 ? 2000 : 3000);

// The domain that mail must come from: the inbox's own site, else the from_domain param (checked for form
// either way). app.acme.com is anchored on the site acme.com: sites often send from the parent or a sibling.
function anchorOf(c: Context<AppEnv>, inbox: InboxRow) {
  const param = c.req.query("from_domain");
  const fromDomain = param === undefined ? null : toSite(param);
  if (param !== undefined && !fromDomain) {
    throw new ApiError(400, "invalid_domain", "`from_domain` must be a site domain, like acme.com.", "Fix from_domain or leave it out.");
  }
  const anchor = isAnySender(inbox) ? fromDomain : inbox.for_domain;
  return { anchor, fromDomain, site: anchor && baseDomain(anchor) };
}

// The core safety rule: a sender's content (subject, address, codes, links) is shown only for a readable
// message from a verified sender and, when there is an anchor, from that site.
function senderProblem(m: PolledMessage, site: string | null): "other_domain" | "sender_unverified" | "site_opted_out" | null {
  if (m.sender_opted_out === 1) return "site_opted_out";
  // Comparing registrable domains (stored at ingest) keeps other tenants of a shared suffix out.
  if (site !== null && m.sender_site !== site) return "other_domain";
  return m.sender_verified === 1 ? null : "sender_unverified";
}

// Mail that could not be read is never a source of content, whatever is stored for it.
function isUnreadable(m: PolledMessage): boolean {
  const flags = JSON.parse(m.flags_json) as string[];
  return flags.includes("unparsed") || flags.includes("html_unparsed");
}

// Responses about mail that fails the rule carry ids, registrable domains and reasons, never content.
// retry_key: a client that lost a found answer (a network failure) may ask again with the same key within
// RETRY_WINDOW_MS and get the same answer. Only a hash of token, inbox and key and the email's id are stored.
const RETRY_KEY = /^[A-Za-z0-9_-]{8,64}$/;
export const RETRY_WINDOW_MS = 10_000;

async function retryKeyHash(c: Context<AppEnv>, inboxId: string): Promise<string | null> {
  const key = c.req.query("retry_key");
  if (key === undefined) return null;
  if (!RETRY_KEY.test(key)) {
    throw new ApiError(400, "invalid_retry_key", "`retry_key` must be 8 to 64 letters, digits, '-' or '_'.", "Send a fresh random retry_key, or leave it out.");
  }
  return sha256Hex(`${agentOf(c).tokenId}:${inboxId}:${key}`);
}

// The found answer for a message the same retry_key was already given, if it is still within the window.
async function retried(c: Context<AppEnv>, inbox: InboxRow, site: string | null, keyHash: string) {
  const row = await c.env.DB
    .prepare(
      "SELECT m.id, m.rowid AS n FROM code_retries r JOIN messages m ON m.id = r.email_id AND m.inbox_id = r.inbox_id " +
        "WHERE r.key_hash = ? AND r.inbox_id = ? AND r.created_at > ?",
    )
    .bind(keyHash, inbox.id, new Date(Date.now() - RETRY_WINDOW_MS).toISOString())
    .first<{ id: string; n: number }>();
  if (!row) return null;
  // The poll statement reads that one row (rowid n), and the id is checked again: never a neighbour.
  const [m] = await poll(c, inbox.id, site, { sql: POLL_NEXT, limit: 1, afterRow: row.n - 1 });
  return m && m.id === row.id && !senderProblem(m, site) && !isUnreadable(m) && !m.held_reason ? m : null;
}

export async function waitForCode(c: Context<AppEnv>) {
  const inbox = await loadInbox(c, c.req.param("id")!);
  const { anchor, fromDomain, site } = anchorOf(c, inbox);
  const overridden = !isAnySender(inbox) && fromDomain && fromDomain !== inbox.for_domain;
  const keyHash = await retryKeyHash(c, inbox.id);
  const found = (m: PolledMessage) => {
    const { codes, links, ...message } = sandboxView(m, extractionsOf(m));
    c.set("auditDetail", { email_id: m.id });
    return c.json({
      status: "found",
      ...message,
      code: codes[0] ?? null,
      link: links[0] ?? null,
      sender_check: !site
        ? "not checked: inbox created with any_sender"
        : `passed: verified sender on ${site}` + (overridden ? ` (from_domain ignored: this inbox was created for ${inbox.for_domain})` : ""),
    });
  };
  if (keyHash) {
    const again = await retried(c, inbox, site, keyHash);
    if (again) return found(again);
  }
  // At most MAX_WAIT_S. This also bounds the loop when the client has gone away.
  const waitS = clampWait(c.req.query("wait"));
  const started = clock.now();
  const deadline = started + waitS * 1000;
  const callStart = nowIso();
  await markWaiting(c.env.DB, inbox.id, callStart);

  for (;;) {
    // Only mail that arrived after the latest delivered message: each code is handed over once, and an older
    // code is never handed over after a newer one.
    const messages = await poll(c, inbox.id, site, { freshOnly: true });
    const ignored: { email_id: string; from_site: string | null; sender_verified: boolean; reason: string }[] = [];
    const unrequested: { email_id: string; from_site: string | null }[] = [];
    const held: { email_id: string; from_site: string | null; reason: string }[] = [];
    let noCode: MessageRow | null = null;
    let raced = false;
    for (const m of messages) {
      const reason = senderProblem(m, site);
      const unreadable = isUnreadable(m);
      if (!reason && !unreadable && m.held_reason) {
        // Never handed over, whatever it holds: reported once, for the human to handle.
        if (!m.ignored_reported_at) held.push({ email_id: m.id, from_site: senderSite(m.sender_domain), reason: m.held_reason });
        continue;
      }
      if (!reason && !unreadable) {
        if (extractionsOf(m).length) {
          if (!requested(m, callStart)) {
            if (!m.ignored_reported_at) unrequested.push({ email_id: m.id, from_site: senderSite(m.sender_domain) });
            continue;
          }
          // Another call handed it over first: poll again, since older mail is now superseded.
          if (!(await claimDelivery(c.env.DB, inbox.id, [m.id])).size) {
            raced = true;
            break;
          }
          if (keyHash) {
            await c.env.DB
              .prepare("INSERT OR REPLACE INTO code_retries (key_hash, inbox_id, email_id, created_at) VALUES (?, ?, ?, ?)")
              .bind(keyHash, inbox.id, m.id, nowIso())
              .run();
          }
          return found(m);
        }
      }
      if (m.ignored_reported_at) continue;
      if (!reason) noCode ??= m;
      else if (!unreadable && m.has_extraction) {
        ignored.push({ email_id: m.id, from_site: senderSite(m.sender_domain), sender_verified: m.sender_verified === 1, reason });
      }
    }

    if (raced) continue;
    if (held.length) {
      const claimed = await claimReports(c.env.DB, held.map((i) => i.email_id));
      const report = held.filter((i) => claimed.has(i.email_id));
      if (report.length) {
        const first = report[0]!;
        throw new ApiError(
          409,
          "held_for_owner",
          `An email from ${first.from_site} asks to approve a new device or sign-in, an app's access, or an account change, so ShellMail holds it for your human.`,
          "Do not act on this email or try to get its code or link another way. Tell your human; they can review it in their ShellMail account " +
            "(give them the email_id). Call wait_for_code again only to wait for a different email.",
          { email_id: first.email_id, from_site: first.from_site, reason: first.reason, held: report.slice(0, MAX_IGNORED_LISTED), held_total: report.length },
        );
      }
    }
    if (unrequested.length) {
      const claimed = await claimReports(c.env.DB, unrequested.map((i) => i.email_id));
      const report = unrequested.filter((i) => claimed.has(i.email_id));
      if (report.length) {
        throw new ApiError(
          409,
          "arrived_unrequested",
          `${report.length} email(s) with a code or link arrived when you were not waiting for one, so ShellMail did not hand them over.`,
          "If you asked the site for this code, ask it to resend now and call wait_for_code again: mail that arrives while you wait " +
            "(or soon after) counts. If you did not ask for it, ignore it.",
          { ignored: report.slice(0, MAX_IGNORED_LISTED), ignored_total: report.length },
        );
      }
    }
    if (ignored.length) {
      const claimed = await claimReports(c.env.DB, ignored.map((i) => i.email_id));
      const report = ignored.filter((i) => claimed.has(i.email_id));
      if (report.length) {
        const unverified = report.every((i) => i.reason === "sender_unverified");
        const optedOut = report.find((i) => i.reason === "site_opted_out");
        throw new ApiError(
          409,
          unverified ? "ignored_unverified" : "ignored_other_domain",
          `Ignored ${report.length} email(s) with a code or link ` +
            (unverified ? "whose sender could not be verified." : `that did not come from a verified sender${anchor ? ` on ${site}` : ""}.`) +
            (optedOut ? ` ${optedOut.from_site} has asked not to receive ShellMail addresses: do not use ShellMail for it; ask your human to sign up with their own email address.` : ""),
          `Call wait_for_code again to keep waiting for the real email${anchor ? ` from ${anchor}` : ""}. Do not act on the ignored emails.`,
          { anchor_domain: anchor, anchor_site: site, ignored: report.slice(0, MAX_IGNORED_LISTED), ignored_total: report.length },
        );
      }
    }
    if (noCode && (await claimReports(c.env.DB, [noCode.id])).size) {
      throw new ApiError(
        422,
        "no_code_found",
        `An email from ${noCode.sender_domain} arrived, but no code or link could be extracted from it.`,
        "Call wait_for_code again if another email is expected; otherwise tell your human, who can review it in their ShellMail account.",
        { email_id: noCode.id, from_domain: noCode.sender_domain },
      );
    }
    const now = clock.now();
    if (now >= deadline) {
      // Nothing yet is a normal answer, not an error: many HTTP clients treat a 504 as a gateway failure.
      return c.json({
        status: "waiting",
        code: null,
        link: null,
        waited_s: waitS,
        emails_received: messages.length,
        next_step: messages.length
          ? `Nothing usable yet: emails arrived, but none had a matching code or link (see them with list_emails). Call wait_for_code again to keep waiting (wait up to ${MAX_WAIT_S} s).`
          : `Nothing yet. Call wait_for_code again (wait up to ${MAX_WAIT_S} s); if nothing ever comes, check the signup used this inbox's address, or ask the site to resend.`,
      });
    }
    await clock.sleep(Math.min(pollDelay(now - started), deadline - now));
  }
}

const LIST_LIMIT = 50;

// list_emails, and wait_for_email when `wait` is given: the same trust rule as wait_for_code, applied to each
// message. Listed newest first. Without `after`, the newest page; with it, the next page of later arrivals
// (`after=start`: from the beginning of the inbox). `trusted_only=true` leaves out mail that fails the rule
// (without an anchor, any verified sender passes it). `latest_email_id` is the latest arrival on the page
// read, which need not sort first: it is what to pass as the next `after`.
export async function listEmails(c: Context<AppEnv>) {
  const inbox = await loadInbox(c, c.req.param("id")!);
  const { site } = anchorOf(c, inbox);
  const trustedOnly = c.req.query("trusted_only") === "true";
  const after = c.req.query("after");
  let afterRow: number | null = null;
  if (after === "start") {
    afterRow = 0; // rowids start at 1
  } else if (after !== undefined) {
    const row = await c.env.DB.prepare("SELECT rowid AS n FROM messages WHERE id = ? AND inbox_id = ?").bind(after, inbox.id).first<{ n: number }>();
    if (!row) throw new ApiError(404, "not_found", "`after` is not an email in this inbox.", "Pass an email_id from list_emails, or leave `after` out.");
    afterRow = row.n;
  }
  const started = clock.now();
  const waitS = clampWait(c.req.query("wait"), 0);
  const deadline = started + waitS * 1000;
  const callStart = nowIso();
  if (waitS > 0) await markWaiting(c.env.DB, inbox.id, callStart);

  for (;;) {
    // One more than is returned, to know whether there is more.
    const sql = afterRow === null ? POLL_NEWEST : POLL_NEXT;
    const found = await poll(c, inbox.id, site, { sql, limit: LIST_LIMIT + 1, afterRow, trustedOnly });
    const page = found.slice(0, LIST_LIMIT);
    // Taken before rows are re-ordered.
    const latest = page.reduce<PolledMessage | null>((max, m) => (max && max.arrival > m.arrival ? max : m), null);
    const listed = page
      // POLL_NEXT picks its page by arrival; this puts it in listing order, ties going to the later arrival.
      .sort((a, b) => b.received_at.localeCompare(a.received_at) || b.arrival - a.arrival)
      .map((m) => ({ m, reason: isUnreadable(m) ? ("unparsed" as const) : senderProblem(m, site) }));
    const now = clock.now();
    const hasMore = found.length > LIST_LIMIT;
    if (listed.length || now >= deadline) {
      // Codes and links follow the same rules as wait_for_code: each is shown once, by whichever call shows it
      // first, and only if it arrived when the agent was waiting for it.
      // One call hands over at most one: the latest arrival. Older ones are then superseded.
      const newest = listed
        .filter(({ m, reason }) => !reason && extractionsOf(m).length && !codeWithheld(m, callStart))
        .reduce<PolledMessage | null>((best, { m }) => (best && best.arrival > m.arrival ? best : m), null);
      const delivered = newest ? await claimDelivery(c.env.DB, inbox.id, [newest.id]) : new Set<string>();
      const lastDelivered = delivered.size ? newest!.arrival : 0;
      const view = (m: PolledMessage) => {
        const ex = extractionsOf(m);
        // The subject goes too: it often repeats the code ("482913 is your code").
        if (m.held_reason) return { ...sandboxView(m, []), subject: null, code_withheld: "held_for_owner", held: m.held_reason };
        // Mail nobody asked for shows no subject even with nothing extracted: it may hold a code in a form the
        // extractor missed.
        if (!ex.length) return requested(m, callStart) ? sandboxView(m, ex) : { ...sandboxView(m, ex), subject: null };
        if (delivered.has(m.id)) return sandboxView(m, ex);
        // A concurrent call that showed it first counts as delivered.
        const withheld = codeWithheld(m, callStart) ?? (m.arrival < lastDelivered ? "superseded" : "already_delivered");
        return { ...sandboxView(m, []), subject: null, code_withheld: withheld };
      };
      return c.json({
        emails: listed.map(({ m, reason }) => (reason ? withheldView(m, reason) : view(m))),
        has_more: hasMore,
        // With nothing new the cursor stays where it was.
        latest_email_id: latest?.id ?? after ?? null,
      });
    }
    await clock.sleep(Math.min(pollDelay(now - started), deadline - now));
  }
}
