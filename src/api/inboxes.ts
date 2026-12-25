import type { Context } from "hono";
import type { AppEnv } from "./app";
import { newId, randomString } from "../lib/crypto";
import { baseDomain, normalizeDomain, registrableHost } from "../lib/domains";
import { ApiError } from "../lib/errors";
import { clampWait, clock, readBody } from "../lib/http";
import { HOUR, checkRate } from "../lib/ratelimit";
import { isoIn, nowIso, parseTtl } from "../lib/time";
import { purgeInbox } from "../purge";
import { readSettings } from "../settings";
import { sandboxView, type ExtractionRow, type MessageRow } from "./views";

export interface InboxRow {
  id: string;
  owner_id: string;
  address: string;
  for_domain: string | null;
  keep: number;
  expires_at: string | null;
  created_at: string;
}

const INBOX_ID = /^ibx_[a-z2-7]{16}$/;
const INBOX_COLUMNS = "id, owner_id, address, for_domain, keep, expires_at, created_at";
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

export const MAX_ACTIVE_INBOXES_PER_OWNER = 500;
const ADDRESS_ATTEMPTS = 4; // the first draw and three retries

const view = (i: InboxRow) => ({ inbox_id: i.id, address: i.address, for_domain: i.for_domain, expires_at: i.expires_at, created_at: i.created_at });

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

// Inserts the inbox under a fresh random address. The cap is checked in the same statement as the
// insert, so parallel requests cannot all slip under it.
async function insertInbox(c: Context<AppEnv>, tokenId: string, inbox: Omit<InboxRow, "address">): Promise<InboxRow> {
  for (let attempt = 0; attempt < ADDRESS_ATTEMPTS; attempt++) {
    // Base32 (a-z, 2-7): never contains '+'.
    const row: InboxRow = { ...inbox, address: `${randomString(10)}@${c.env.DOMAIN}` };
    try {
      const res = await c.env.DB
        .prepare(
          "INSERT INTO inboxes (id, owner_id, created_by_token, address, for_domain, keep, expires_at, created_at) " +
            "SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE (SELECT COUNT(*) FROM inboxes WHERE owner_id = ?2 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?8)) < ?9",
        )
        .bind(row.id, row.owner_id, tokenId, row.address, row.for_domain, row.keep, row.expires_at, row.created_at, MAX_ACTIVE_INBOXES_PER_OWNER)
        .run();
      if (!res.meta.changes) {
        throw new ApiError(429, "too_many_inboxes", `This owner already has ${MAX_ACTIVE_INBOXES_PER_OWNER} active inboxes.`, "Delete inboxes you no longer need, or wait for them to expire.");
      }
      return row;
    } catch (error) {
      // Deleted inboxes keep their row, so an old address is never handed out again.
      if (!(error instanceof Error && error.message.includes("UNIQUE constraint failed: inboxes.address"))) throw error;
    }
  }
  throw new ApiError(503, "address_unavailable", "Could not allocate an address.", "Try again.");
}

export async function createInbox(c: Context<AppEnv>) {
  const p = agentOf(c);
  const body = await readBody(c, false);
  const owner = await c.env.DB.prepare("SELECT settings_json FROM owners WHERE id = ?").bind(p.ownerId).first<{ settings_json: string | null }>();
  const settings = readSettings(owner?.settings_json);

  const forDomain = body.for === undefined || body.for === null ? null : parseSite(body.for);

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

  await checkRate(c.env.DB, `inbox:${p.tokenId}`, 60, HOUR);
  const row = await insertInbox(c, p.tokenId, {
    id: newId("ibx"),
    owner_id: p.ownerId,
    for_domain: forDomain,
    keep: keep ? 1 : 0,
    expires_at: expiresAt,
    created_at: nowIso(),
  });
  c.set("auditTarget", row.id);
  return c.json(view(row), 201);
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

// Verified, and on the site's domain when there is one. ?5 is that domain or null. Coarser than the check in
// waitForCode (public suffixes), which decides. (Not LIKE: D1 limits a LIKE pattern to 50 bytes.)
const TRUSTED =
  "(m.sender_verified = 1 AND (?5 IS NULL OR (m.sender_domain IS NOT NULL AND (m.sender_domain = ?5 OR substr(m.sender_domain, -length(?5) - 1) = '.' || ?5))))";

// Everything one poll needs, as one statement, so a long wait stays within D1's per-request query limit.
// No rows: the inbox is gone or out of scope. An inbox with no mail is one row with a null id.
// Codes and links are loaded only for trusted mail. Trusted mail sorts first when there is a site, so no flood
// of other mail can push it past the limit. Binds: inbox, owner, token, limit, site.
const POLL =
  "SELECT i.expires_at, EXISTS (SELECT 1 FROM tokens t WHERE t.id = ?3 AND t.revoked_at IS NULL) AS token_ok, " +
  "m.id, m.received_at, m.from_address, m.sender_domain, m.sender_verified, m.subject, m.flags_json, m.ignored_reported_at, " +
  "EXISTS (SELECT 1 FROM extractions e WHERE e.message_id = m.id AND e.ignored_reason IS NULL) AS has_extraction, " +
  `CASE WHEN ${TRUSTED} THEN (SELECT json_group_array(json_object('kind', e.kind, 'value', e.value, 'rank', e.rank, 'seq', e.rowid)) ` +
  "FROM extractions e WHERE e.message_id = m.id AND e.ignored_reason IS NULL) END AS extractions " +
  "FROM inboxes i LEFT JOIN messages m ON m.inbox_id = i.id " +
  "WHERE i.id = ?1 AND i.owner_id = ?2 AND (i.created_by_token = ?3 OR i.assigned_token = ?3) AND i.deleted_at IS NULL " +
  // Trusted mail sorts first in both modes (with no anchor TRUSTED reduces to sender_verified = 1),
  // so a flood of junk can never push the real code out of the LIMIT window.
  `ORDER BY ${TRUSTED} DESC, m.received_at DESC, m.rowid DESC LIMIT ?4`;

type PolledMessage = MessageRow & { has_extraction: number; extractions: string | null };
type PollRow = { expires_at: string | null; token_ok: number } & (PolledMessage | (Omit<PolledMessage, "id"> & { id: null }));

async function poll(c: Context<AppEnv>, inboxId: string, site: string | null): Promise<PolledMessage[]> {
  const p = agentOf(c);
  const { results } = await c.env.DB.prepare(POLL).bind(inboxId, p.ownerId, p.tokenId, MESSAGE_LIMIT, site).all<PollRow>();
  const inbox = results[0];
  if (!inbox) throw inboxNotFound();
  if (!inbox.token_ok) throw new ApiError(401, "unauthorized", "Missing or invalid credentials.", "Send Authorization: Bearer <token>.");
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

// Poll every second at first, then less often: a 60s wait is about 31 polls.
const pollDelay = (elapsedMs: number) => (elapsedMs < 10_000 ? 1000 : elapsedMs < 30_000 ? 2000 : 3000);

// The core safety rule: a code or link is returned only from a verified sender, and when there is an anchor
// domain, only from one on that site. Responses about other mail carry ids, domains and reasons, never content.
export async function waitForCode(c: Context<AppEnv>) {
  const inbox = await loadInbox(c, c.req.param("id")!);
  // The inbox's own site wins over from_domain, which is still checked for form.
  const param = c.req.query("from_domain");
  const fromDomain = param === undefined ? null : toSite(param);
  if (param !== undefined && !fromDomain) {
    throw new ApiError(400, "invalid_domain", "`from_domain` must be a site domain, like acme.com.", "Fix from_domain or leave it out.");
  }
  const anchor = inbox.for_domain ?? fromDomain;
  // app.acme.com is anchored on acme.com: sites often send from the parent or a sibling subdomain.
  const site = anchor && baseDomain(anchor);
  const overridden = inbox.for_domain && fromDomain && fromDomain !== inbox.for_domain;
  // At most 60s. This also bounds the loop when the client has gone away.
  const waitS = clampWait(c.req.query("wait"));
  const started = clock.now();
  const deadline = started + waitS * 1000;

  for (;;) {
    const messages = await poll(c, inbox.id, site);
    const ignored: { email_id: string; from_domain: string | null; sender_verified: boolean; reason: string }[] = [];
    let noCode: MessageRow | null = null;
    for (const m of messages) {
      // Comparing registrable domains keeps other tenants of a shared suffix out.
      const domainOk = site === null || (m.sender_domain !== null && baseDomain(m.sender_domain) === site);
      const trusted = m.sender_verified === 1 && domainOk;
      const view = sandboxView(m, trusted ? extractionsOf(m) : []);
      // Mail that could not be read is never a source of codes, whatever is stored for it.
      const unreadable = view.flags.includes("unparsed") || view.flags.includes("html_unparsed");
      const code = unreadable ? null : (view.codes[0] ?? null);
      const link = unreadable ? null : (view.links[0] ?? null);
      if (trusted && (code || link)) {
        c.set("auditDetail", { email_id: m.id });
        const { codes, links, ...message } = view;
        return c.json({
          ...message,
          code,
          link,
          sender_check: !site
            ? "not checked: the sender is verified, but its domain was not compared; create the inbox with `for` (or pass from_domain) to block lookalike domains"
            : `passed: verified sender on ${site}` + (overridden ? ` (from_domain ignored: this inbox was created for ${inbox.for_domain})` : ""),
        });
      }
      if (m.ignored_reported_at) continue;
      if (trusted) noCode ??= m;
      else if (!unreadable && m.has_extraction) {
        ignored.push({ email_id: m.id, from_domain: m.sender_domain, sender_verified: view.sender_verified, reason: domainOk ? "sender_unverified" : "other_domain" });
      }
    }

    if (ignored.length) {
      const claimed = await claimReports(c.env.DB, ignored.map((i) => i.email_id));
      const report = ignored.filter((i) => claimed.has(i.email_id));
      if (report.length) {
        throw new ApiError(
          409,
          "ignored_other_domain",
          `Ignored ${report.length} email(s) with a code or link that did not come from a verified sender${anchor ? ` on ${site}` : ""}.`,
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
        "Ask your human to inspect it with the owner key (GET /v2/emails/{id}/raw), or call wait_for_code again if another email is expected.",
        { email_id: noCode.id, from_domain: noCode.sender_domain },
      );
    }
    const now = clock.now();
    if (now >= deadline) {
      throw new ApiError(
        408,
        "timeout",
        `No matching code arrived within ${waitS} seconds.`,
        messages.length ? "Emails arrived but none had a matching code; check them with list_emails." : "Check that the signup used this inbox's address, then call wait_for_code again.",
        { waited_seconds: waitS, emails_received: messages.length },
      );
    }
    await clock.sleep(Math.min(pollDelay(now - started), deadline - now));
  }
}
