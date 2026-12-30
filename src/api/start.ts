// src/api/start.ts — the device flow folded into an agent's first call (proposal 5.3, 5.7).
// POST /v2/start issues a session, an unclaimed owner with one Sandbox token, and optionally a demo inbox.
// Nothing here sends mail, and nothing here ever returns an owner key.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { CLIENT_HEADER, clientOf } from "../client";
import { newAddress } from "../lib/addresses";
import { newId, newSecret, randomCode6, randomString, sha256Hex } from "../lib/crypto";
import { baseDomain, domainOf } from "../lib/domains";
import { ApiError } from "../lib/errors";
import { clampWait, clock, readBody } from "../lib/http";
import { DAY, HOUR, checkRate, rateFreesAt, takeRate } from "../lib/ratelimit";
import { ipBuckets, rateKeySecret } from "../lib/ratekeys";
import { isoIn, nowIso } from "../lib/time";
import type { Env } from "../env";
import { track, type Dims } from "../metrics";
import {
  DEMO_INBOX_TTL_MS,
  SESSION_SECRET,
  SESSION_TTL_MS,
  APPROVED_SESSION_KEEP_MS,
  UNCLAIMED_SETTINGS,
  agentTokenFor,
  cleanClient,
  demoSender,
  formatUserCode,
  maskEmail,
  newUserCode,
  ownerSender,
  placeholderEmail,
  tryDomain,
  verifyTokenFor,
  verifyUrlFor,
} from "../start";
import { writeDemoMessage } from "../inbound/handler";
import { agentOf } from "./inboxes";

// Per network: testers on one office or home network share a narrow bucket, so a few restarts must fit.
const START_PER_HOUR = 10;
const START_PER_DAY = 20;
const START_WIDE_PER_DAY = 30;
const DEFAULT_DEMO_DAILY_CAP = 1000;
const POLLS_PER_MINUTE = 120;
const POLL_INTERVAL_S = 2;
const INSERT_ATTEMPTS = 3;

export type FunnelStep = Dims<"start_funnel">["step"];
export const funnel = (env: Env, step: FunnelStep, client: string | null) => track(env, "start_funnel", { step, client: clientOf(client ?? undefined) });

const DEFAULT_START_HOURLY_CAP = 200;
function startHourlyCap(env: Env): number {
  const n = Number(env.START_HOURLY_CAP?.trim() || NaN);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_START_HOURLY_CAP;
}

function demoCap(env: Env): number {
  const n = Number(env.START_DEMO_DAILY_CAP?.trim() || NaN);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_DEMO_DAILY_CAP;
}

// Like checkRate, but the refusal says when this network may start again: retry_after_s, and the wait in words.
async function startRate(db: D1Database, key: string, limit: number, windowMs: number): Promise<void> {
  if (await takeRate(db, key, limit, windowMs)) return;
  const now = Date.now();
  const at = (await rateFreesAt(db, key, windowMs, limit)) ?? now + windowMs;
  const seconds = Math.max(1, Math.ceil((at - now) / 1000));
  const minutes = Math.ceil(seconds / 60);
  const wait = minutes < 120 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${Math.ceil(minutes / 60)} hours`;
  const until = new Date(at).toISOString().slice(11, 16);
  throw new ApiError(
    429,
    "rate_limited",
    `Too many sessions were started from this network (at most ${limit} ${windowMs >= DAY ? "a day" : "an hour"}).`,
    `Wait ${wait} (until ${until} UTC), then start a new session (POST /v2/start). If you already have a session or token, keep using it instead.`,
    { retry_after_s: seconds },
  );
}

// The approval page for a session: /go/<token>, the token derived from the session id (src/start.ts verifyTokenFor).
export const verifyUrl = async (c: Context<AppEnv>, sessionId: string) =>
  verifyUrlFor(new URL(c.req.url).origin, await verifyTokenFor(rateKeySecret(c.env), sessionId));

// The two-letter country Cloudflare saw the request from, for the approval page. Nothing finer is kept.
function countryOf(c: Context<AppEnv>): string | null {
  const country = (c.req.raw as { cf?: { country?: unknown } }).cf?.country;
  return typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null;
}

export async function startSession(c: Context<AppEnv>) {
  const body = await readBody(c, false);
  // An `email` from the agent is ignored: the human types their own on the page, so an agent can never
  // steer the sign-in link to a mailbox it reads.
  if (body.demo !== undefined && body.demo !== null && typeof body.demo !== "boolean") {
    throw new ApiError(400, "invalid_demo", "`demo` must be true or false.", "Send demo as a JSON boolean, or leave it out.");
  }
  const client = cleanClient(body.client) ?? cleanClient(c.req.header(CLIENT_HEADER));

  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const { narrow, wide } = await ipBuckets(ip, rateKeySecret(c.env));
  await startRate(c.env.DB, `start-ip:${narrow}`, START_PER_HOUR, HOUR);
  await startRate(c.env.DB, `start-ip-day:${narrow}`, START_PER_DAY, DAY);
  await startRate(c.env.DB, `start-net-day:${wide}`, START_WIDE_PER_DAY, DAY);
  // Across all callers: each session writes an owner, a token and a session row, so the whole service is capped.
  if (!(await takeRate(c.env.DB, "start-global", startHourlyCap(c.env), HOUR))) {
    throw new ApiError(503, "start_busy", "Too many agents are starting right now.", "Wait up to 60 minutes, then start a new session (POST /v2/start).");
  }

  const domain = tryDomain(c.env);
  // Past the cap the session is still issued: exhausting it takes away the shortcut, never onboarding.
  const demo = body.demo !== false && domain !== null && (await takeRate(c.env.DB, "start-demo", demoCap(c.env), DAY));

  const secret = newSecret("sms");
  const token = await agentTokenFor(secret);
  const ownerId = newId("own");
  const tokenId = newId("tok");
  const sessionId = newId("ses");
  const inboxId = newId("ibx");
  const now = nowIso();
  const expiresAt = isoIn(SESSION_TTL_MS);
  const demoExpiresAt = isoIn(DEMO_INBOX_TTL_MS);
  const db = c.env.DB;
  const url = await verifyUrl(c, sessionId);
  const [secretHash, tokenHash, unusableKeyHash, verifyHash] = await Promise.all([
    sha256Hex(secret),
    sha256Hex(token),
    sha256Hex(newSecret("smo")),
    sha256Hex(new URL(url).pathname.slice("/go/".length)),
  ]);

  const demoSite = domainOf(demoSender(c.env));
  let userCode = "";
  let address = "";
  for (let attempt = 0; ; attempt++) {
    userCode = newUserCode();
    address = demo && domain ? newAddress(domain) : "";
    const stmts = [
      db
        .prepare(
          "INSERT INTO owners (id, email, owner_key_hash, settings_json, tier, unclaimed_expires_at, origin_client, created_at) VALUES (?, ?, ?, ?, 'unclaimed', ?, ?, ?)",
        )
        .bind(ownerId, placeholderEmail(ownerId), unusableKeyHash, JSON.stringify(UNCLAIMED_SETTINGS), expiresAt, client, now),
      db.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, label, created_at) VALUES (?, ?, ?, 'sandbox', 'first run', ?)").bind(tokenId, ownerId, tokenHash, now),
      db
        .prepare(
          "INSERT INTO start_sessions (id, secret_hash, user_code, verify_hash, email, status, owner_id, token_id, client, country, ip_bucket, created_at, expires_at) " +
            "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(sessionId, secretHash, userCode, verifyHash, null, ownerId, tokenId, client, countryOf(c), narrow, now, expiresAt),
    ];
    if (demo) {
      // Anchored on the demo sender's domain, so wait_for_code checks the sender too.
      stmts.push(
        db
          .prepare("INSERT INTO inboxes (id, owner_id, created_by_token, address, for_domain, site_key, keep, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)")
          .bind(inboxId, ownerId, tokenId, address, demoSite, demoSite && baseDomain(demoSite), demoExpiresAt, now),
      );
    }
    try {
      await db.batch(stmts);
      break;
    } catch (error) {
      // A user code or address drawn twice: draw again. The batch is one transaction, so nothing was kept.
      if (attempt + 1 >= INSERT_ATTEMPTS || !(error instanceof Error && error.message.includes("UNIQUE constraint failed"))) throw error;
    }
  }

  funnel(c.env, "start_created", client);
  if (demo) funnel(c.env, "demo_issued", client);
  return c.json(
    {
      session_secret: secret,
      user_code: formatUserCode(userCode),
      verify_url: url,
      expires_at: expiresAt,
      poll_interval_s: POLL_INTERVAL_S,
      demo: demo ? { agent_token: token, inbox_id: inboxId, address, expires_at: demoExpiresAt } : null,
      message:
        "Give verify_url and user_code only to your own human: the page asks them to type user_code. " +
        "Then wait for approval by polling with session_secret (POST /v2/start/poll); it returns approved_by (masked): tell your human which account you joined. " +
        (demo
          ? "Until then, only the demo inbox works: send yourself a demo code (POST /v2/demo/send), then call wait_for_code on it. " +
            "demo.agent_token is your token: once approved it works everywhere, and no new token is issued."
          : "The poll returns your agent token once approved."),
    },
    201,
  );
}

interface SessionRow {
  id: string;
  status: string;
  expires_at: string;
  client: string | null;
  email: string | null;
  approved_at?: string | null;
  token_revoked?: number | null;
}

const sessionGone = (code: "session_expired" | "session_denied") =>
  new ApiError(
    410,
    code,
    code === "session_expired" ? "This session has expired, or does not exist." : "The human denied this session.",
    code === "session_expired"
      ? "Start a new session (POST /v2/start)."
      : "This session's token no longer works. Ask your human before trying again; to retry, start a new session (POST /v2/start).",
  );

const tokenRevoked = () =>
  new ApiError(410, "token_revoked", "Your human revoked this agent's token after approving it.", "Ask your human before trying again; to retry, start a new session (POST /v2/start).");

// Marks a pending session past its expiry as expired. Only the request that changes it counts it.
export async function expireSession(env: Env, s: SessionRow): Promise<void> {
  const r = await env.DB.prepare("UPDATE start_sessions SET status = 'expired' WHERE id = ? AND status = 'pending'").bind(s.id).run();
  if (r.meta.changes === 1) funnel(env, "expired_unapproved", s.client);
}

export async function pollSession(c: Context<AppEnv>) {
  const body = await readBody(c);
  const secret = typeof body.session_secret === "string" ? body.session_secret : "";
  if (!SESSION_SECRET.test(secret)) {
    throw new ApiError(400, "invalid_session_secret", "`session_secret` must be the value POST /v2/start returned.", "Send the session_secret your session start returned, as {\"session_secret\": \"sms_...\"}.");
  }
  const waitS = clampWait(typeof body.wait === "number" || typeof body.wait === "string" ? String(body.wait) : undefined, 0);
  const lookup = c.env.DB.prepare("SELECT id, status, expires_at, client, email, approved_at, " +
      "(SELECT revoked_at IS NOT NULL FROM tokens WHERE tokens.id = start_sessions.token_id) AS token_revoked " +
      "FROM start_sessions WHERE secret_hash = ?").bind(await sha256Hex(secret));
  let s = await lookup.first<SessionRow>();
  if (!s) throw sessionGone("session_expired");
  // Only polls that answer at once are counted: a pending long-poll holds its request for at least one poll
  // interval, so it limits itself, and a row per long-poll would only fill rate_events.
  if (waitS === 0 || s.status !== "pending") await checkRate(c.env.DB, `poll:${s.id}`, POLLS_PER_MINUTE, 60_000);

  const started = clock.now();
  const deadline = started + waitS * 1000;
  for (;;) {
    if (s.status === "approved") {
      // Same cutoff as retention, so a late retention run never stretches it.
      if (!s.approved_at || Date.parse(s.approved_at) + APPROVED_SESSION_KEEP_MS <= Date.now()) throw sessionGone("session_expired");
      if (s.token_revoked) throw tokenRevoked();
      // Who approved, masked, so the agent can check with its human that it joined their account.
      const by = s.email ? maskEmail(s.email) : null;
      return c.json({
        status: "approved",
        agent_token: await agentTokenFor(secret),
        profile: "sandbox",
        approved_by: by,
        message:
          `Approved by ${by ?? "your human"}. agent_token is the same token the demo gave you, if you had one: it works now on every Sandbox route, and no new token is issued. ` +
          "Tell your human this address; if it is not theirs, stop using this token and start a new session (POST /v2/start).",
      });
    }
    if (s.status === "denied") throw sessionGone("session_denied");
    if (s.status !== "pending" || s.expires_at <= nowIso()) {
      await expireSession(c.env, s);
      throw sessionGone("session_expired");
    }
    const now = clock.now();
    if (now >= deadline) {
      return c.json({ status: "pending", expires_at: s.expires_at, verify_url: await verifyUrl(c, s.id), poll_interval_s: POLL_INTERVAL_S });
    }
    await clock.sleep(Math.min(POLL_INTERVAL_S * 1000, deadline - now));
    s = (await lookup.first<SessionRow>()) ?? { ...s, status: "expired" };
  }
}

// Puts a code from the demo sender into the session's demo inbox, once per session. No mail is sent, so it
// never spends the owner-mail budget (src/inbound/handler.ts writeDemoMessage).
export async function sendDemo(c: Context<AppEnv>) {
  const p = agentOf(c);
  const domain = tryDomain(c.env);
  const now = nowIso();
  const row = domain
    ? await c.env.DB
        .prepare(
          "SELECT s.id, s.client, s.demo_sent_at, i.id AS inbox_id, i.address FROM start_sessions s JOIN inboxes i ON i.created_by_token = s.token_id " +
            "WHERE s.token_id = ? AND i.owner_id = ? AND i.deleted_at IS NULL AND i.expires_at > ? AND i.address LIKE '%@' || ? LIMIT 1",
        )
        // A host name has no LIKE wildcards in it (src/lib/domains.ts).
        .bind(p.tokenId, p.ownerId, now, domain)
        .first<{ id: string; client: string | null; demo_sent_at: string | null; inbox_id: string; address: string }>()
    : null;
  if (!row) throw new ApiError(404, "not_found", "This token has no live demo inbox.", "Demo inboxes come only with a new session and last an hour; start one for another (POST /v2/start).");
  const alreadySent = () => new ApiError(429, "demo_already_sent", "The demo code was already sent for this session.", `Call wait_for_code on ${row.inbox_id}.`);
  if (row.demo_sent_at) throw alreadySent();
  if (demoSender(c.env) === ownerSender(c.env)) {
    console.error("demo_sender_misconfigured");
    throw new ApiError(503, "demo_unavailable", "This server cannot send demo mail right now.", "Ask whoever runs it to set DEMO_FROM to an address other than MAIL_FROM.");
  }
  const claimed = await c.env.DB.prepare("UPDATE start_sessions SET demo_sent_at = ? WHERE id = ? AND demo_sent_at IS NULL").bind(now, row.id).run();
  if (!claimed.meta.changes) throw alreadySent();
  let written = false;
  try {
    written = await writeDemoMessage(c.env, { id: row.inbox_id, ownerId: p.ownerId }, demoSender(c.env), randomCode6());
  } finally {
    // Not written, so it may be tried again.
    if (!written) await c.env.DB.prepare("UPDATE start_sessions SET demo_sent_at = NULL WHERE id = ? AND demo_sent_at = ?").bind(row.id, now).run();
  }
  if (!written) throw new ApiError(409, "demo_inbox_full", "The demo inbox already holds as many messages as it can.", `Call wait_for_code on ${row.inbox_id}.`);
  funnel(c.env, "demo_code_sent", row.client);
  c.set("auditTarget", row.inbox_id);
  return c.json(
    { status: "sent", inbox_id: row.inbox_id, next_step: `Wait for the code with wait_for_code on ${row.inbox_id} (GET /v2/inboxes/${row.inbox_id}/code?wait=30). It arrives within seconds.` },
    202,
  );
}
