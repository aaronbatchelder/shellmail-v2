import type { Context } from "hono";
import type { AppEnv } from "./app";
import { newId, randomString } from "../lib/crypto";
import { normalizeDomain, registrableHost } from "../lib/domains";
import { ApiError } from "../lib/errors";
import { readBody } from "../lib/http";
import { HOUR, checkRate } from "../lib/ratelimit";
import { isoIn, nowIso, parseTtl } from "../lib/time";
import { purgeInbox } from "../purge";
import { readSettings } from "../settings";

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

// Anything the token may not see is a 404, so it can't learn whether another's inbox exists.
export async function loadInbox(c: Context<AppEnv>, id: string, opts: { allowExpired?: boolean } = {}): Promise<InboxRow> {
  const p = agentOf(c);
  const row = INBOX_ID.test(id)
    ? await c.env.DB
        .prepare(`SELECT ${INBOX_COLUMNS} FROM inboxes WHERE id = ? AND ${IN_SCOPE}`)
        .bind(id, p.ownerId, p.tokenId, p.tokenId)
        .first<InboxRow>()
    : null;
  if (!row) throw new ApiError(404, "not_found", "No inbox with that id for this token.", "List your inboxes, or create one with create_inbox.");
  if (!opts.allowExpired && row.expires_at && row.expires_at <= nowIso()) {
    throw new ApiError(410, "inbox_expired", `This inbox expired at ${row.expires_at}.`, "Create a new inbox with create_inbox.", { expired_at: row.expires_at });
  }
  return row;
}

export const MAX_ACTIVE_INBOXES_PER_OWNER = 500;
const ADDRESS_ATTEMPTS = 4; // the first draw and three retries

const view = (i: InboxRow) => ({ inbox_id: i.id, address: i.address, for_domain: i.for_domain, expires_at: i.expires_at, created_at: i.created_at });

function parseSite(value: unknown): string {
  const host = typeof value === "string" ? normalizeDomain(value) : null;
  // A bare public suffix (co.uk, vercel.app) is not a site: anchoring on it would trust every tenant.
  const site = host && registrableHost(host);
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
