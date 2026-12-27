// src/api/v1/account.ts
// v1 account paths. Signup is gone (spec section 9); recovery serves migrated addresses only; the rest act on
// the Full token's own address.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { audit } from "../../audit";
import { newId, newSecret, randomCode6, safeEqual, sha256Hex } from "../../lib/crypto";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { DAY, HOUR, checkRate } from "../../lib/ratelimit";
import { isoIn, nowIso } from "../../lib/time";
import { getMailer } from "../../mailer";
import { track } from "../../metrics";
import { ipBuckets, rateDigest, rateKeySecret } from "../../lib/ratekeys";
import { ownerEmailProblem } from "../../lib/owner-email";
import { takeMailBudget } from "../owners";
import { PLAN_QUOTAS, sentToday } from "../../outbound";
import { purgeInbox } from "../../purge";
import { agentOf } from "../inboxes";
import { mailboxOf } from "./mailbox";

export function addressesGone(): never {
  throw new ApiError(410, "gone", "Creating addresses this way has ended. ShellMail v2 starts every agent with a safe Sandbox token.", "Upgrade with: npx shellmail@2 setup");
}

const lower = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

// Per hour: 10 per requester (/32 or /64) and 40 per network (/24 or /48), HMAC-keyed as owner signup is, so
// rate_events holds no IP; and 3 per address (HMAC of the address, so it holds no address either).
async function rateLimitRecover(c: Context<AppEnv>, address: string): Promise<void> {
  const secret = rateKeySecret(c.env);
  const { narrow, wide } = await ipBuckets(c.req.header("CF-Connecting-IP") ?? "unknown", secret);
  await checkRate(c.env.DB, `recover-ip:${narrow}`, 10, HOUR);
  await checkRate(c.env.DB, `recover-net:${wide}`, 40, HOUR);
  await checkRate(c.env.DB, `recover:${await rateDigest(secret, `address:${address}`)}`, 3, HOUR);
}

// Requests that matched nothing, across everyone, in any 24 hours. Each spends an owner-mail slot (so a match
// cannot be told from a miss), so without this, guesses could use up the mail budget signups need. Past it,
// recovery pauses for everyone, match or not, until the oldest miss is a day old.
const RECOVER_MISSES_PER_DAY = 20;
const RECOVER_MISS_KEY = "recover-miss";

async function recoverPaused(db: D1Database): Promise<boolean> {
  const since = new Date(Date.now() - DAY).toISOString();
  const n = await db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND ts >= ?").bind(RECOVER_MISS_KEY, since).first<number>("n");
  return (n ?? 0) >= RECOVER_MISSES_PER_DAY;
}

// A match issues a new sm_ token and emails it to the recovery address (never in the response). The old token
// keeps working until the new one is first used (src/policy.ts, activateReplacement), so knowing an address
// and its recovery email is not enough to cut a working agent off. The answer and the mail budget spent are
// the same whether or not anything matched, and the work runs after the response.
export async function recoverV1(c: Context<AppEnv>) {
  const body = await readBody(c);
  const address = lower(body.address);
  const email = lower(body.recovery_email);
  if (!address.includes("@") || !email.includes("@")) {
    throw new ApiError(400, "invalid_request", "Send the address and its recovery email.", 'Send {"address": "name@shellmail.ai", "recovery_email": "you@example.com"}.');
  }
  await rateLimitRecover(c, address);
  if (await recoverPaused(c.env.DB)) {
    throw new ApiError(503, "recover_busy", "Address recovery is paused for now after too many requests that matched nothing.", "Try again in a few hours.");
  }
  // One slot of the owner-mail budget (OWNER_MAIL_DAILY_CAP), spent for every request, match or not.
  await takeMailBudget(c);
  c.executionCtx.waitUntil(reissue(c, address, email).catch((err) => console.error("v1_recover_failed", err instanceof Error ? err.name : typeof err)));
  // 200, as in v1's openapi.json.
  return c.json({ ok: true, message: "If that address and recovery email match, a new token was sent to the recovery email." });
}

async function reissue(c: Context<AppEnv>, address: string, email: string): Promise<void> {
  const db = c.env.DB;
  const old = await db
    .prepare(
      "SELECT i.id AS inbox_id, t.id AS token_id, t.owner_id, t.profile, t.send_quota_daily, t.v1_plan, t.label, t.send_suspended_at FROM inboxes i " +
        "JOIN owners o ON o.id = i.owner_id JOIN tokens t ON t.id = i.assigned_token " +
        // Only a verified (never an unclaimed, Stage A) owner's address.
        "WHERE i.address = ? AND o.email = ? AND o.tier = 'verified' AND i.origin = 'v1' AND i.keep = 1 AND i.deleted_at IS NULL AND t.revoked_at IS NULL",
    )
    .bind(address, email)
    .first<{ inbox_id: string; token_id: string; owner_id: string; profile: string; send_quota_daily: number | null; v1_plan: string | null; label: string | null; send_suspended_at: string | null }>();
  if (!old) {
    await db.prepare("INSERT INTO rate_events (key, ts) VALUES (?, ?)").bind(RECOVER_MISS_KEY, nowIso()).run();
    return track(c.env, "v1_recover", { result: "no_match" });
  }
  // A recovery email on a ShellMail or special-use domain is never mailed: it could be another agent's inbox.
  if (ownerEmailProblem(email, c.env)) return track(c.env, "v1_recover", { result: "reserved_email" });
  const mailer = getMailer(c.env);
  const token = newSecret("sm");
  const tokenId = newId("tok");
  const now = nowIso();
  await db.batch([
    // Only the latest request's token can take over: an earlier unused one stops working.
    db.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE replaces_token_id = ?2 AND revoked_at IS NULL").bind(now, old.token_id),
    db
      .prepare(
        // A sending suspension goes with the address: recovering it is no way out of one. (A suspension set
        // after this is carried when the replacement takes over, in src/policy.ts.)
        "INSERT INTO tokens (id, owner_id, token_hash, hash_scheme, profile, send_quota_daily, v1_plan, label, created_at, replaces_token_id, v2_changed_at, send_suspended_at) " +
          "VALUES (?1, ?2, ?3, 'sha256', ?4, ?5, ?6, ?7, ?8, ?9, ?8, ?10)",
      )
      .bind(tokenId, old.owner_id, await sha256Hex(token), old.profile, old.send_quota_daily, old.v1_plan, old.label, now, old.token_id, old.send_suspended_at),
  ]);
  await audit(db, { ownerId: old.owner_id, tokenId, action: "v1.recover", target: old.inbox_id, result: "ok", detail: { replaces: old.token_id } });
  await mailer.send({
    to: email,
    subject: "Your new ShellMail token",
    text:
      `A new token was requested for ${address}.\n\n${token}\n\n` +
      "The old token keeps working until this one is used for the first time; from then on only this one works.\n" +
      "If you did not ask for this, ignore this email: nothing changes unless this token is used.",
  });
  track(c.env, "v1_recover", { result: "reissued" });
}

// Deletes the address and all its mail, and revokes the token. The address is never handed out again.
export async function deleteAddress(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const now = nowIso();
  await c.env.DB.batch([
    // The token, and any replacement POST /api/recover issued for it.
    c.env.DB.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE (id = ?2 OR replaces_token_id = ?2) AND revoked_at IS NULL").bind(now, box.tokenId),
    // With the token: once it is revoked the caller can't retry, so the address must stop taking mail now and
    // be one retention finishes purging if the purge below fails.
    c.env.DB.prepare("UPDATE inboxes SET expires_at = ?1 WHERE id = ?2 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)").bind(now, box.inboxId),
    c.env.DB.prepare("DELETE FROM webhooks WHERE token_id = ?").bind(box.tokenId),
    ...(box.origin === "v1" ? [c.env.DB.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('address', ?, ?)").bind(box.address, now)] : []),
  ]);
  await purgeInbox(c.env, box.inboxId);
  c.set("auditTarget", box.inboxId);
  return c.json({ ok: true, deleted: true, address: box.address });
}

export async function authStatus(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const t = (await c.env.DB
    .prepare("SELECT t.v1_plan, t.send_quota_daily, t.send_suspended_at, o.email_verified_at FROM tokens t JOIN owners o ON o.id = t.owner_id WHERE t.id = ?")
    .bind(box.tokenId)
    .first<{ v1_plan: string | null; send_quota_daily: number | null; send_suspended_at: string | null; email_verified_at: string | null }>())!;
  return c.json({
    address: box.address,
    plan: t.v1_plan ?? "free",
    daily_limit: t.send_quota_daily ?? 0,
    sent_today: await sentToday(c.env.DB, box.tokenId),
    authentication: { recovery_email_verified: t.email_verified_at !== null, send_suspended: t.send_suspended_at !== null },
  });
}

const TIER_CODE_TTL_MS = 5 * 60_000;
const tierPurpose = (tokenId: string) => `tier:${tokenId}`;

// Sends a code to the owner's email (v1's recovery email) when the one given matches. Same answer either way.
export async function verifyRecoveryRequest(c: Context<AppEnv>) {
  const p = agentOf(c);
  await mailboxOf(c);
  const body = await readBody(c);
  await checkRate(c.env.DB, `tier-code:${p.tokenId}`, 3, HOUR);
  // The owner-mail budget, spent whether or not the email matches.
  await takeMailBudget(c);
  const owner = (await c.env.DB.prepare("SELECT email FROM owners WHERE id = ?").bind(p.ownerId).first<{ email: string }>())!;
  // After the response, so its timing does not show whether the email matched.
  if (lower(body.recovery_email) === owner.email && !ownerEmailProblem(owner.email, c.env)) {
    c.executionCtx.waitUntil(sendTierCode(c, owner.email, p.tokenId).catch((err) => console.error("tier_code_failed", err instanceof Error ? err.name : typeof err)));
  }
  return c.json({ ok: true, message: "If that is this address's recovery email, a code was sent to it." }, 202);
}

// Stored first: a code that could not be stored is never mailed (it could never work).
async function sendTierCode(c: Context<AppEnv>, email: string, tokenId: string): Promise<void> {
  const code = randomCode6();
  await c.env.DB
    .prepare(
      "INSERT INTO owner_codes (email, purpose, code_hash, expires_at, attempts) VALUES (?, ?, ?, ?, 0) " +
        "ON CONFLICT(email, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0",
    )
    .bind(email, tierPurpose(tokenId), await sha256Hex(code), isoIn(TIER_CODE_TTL_MS))
    .run();
  await getMailer(c.env).send({
    to: email,
    subject: "Your ShellMail verification code",
    text: `Your ShellMail verification code is ${code}. It expires in 5 minutes. If you did not ask for this, ignore this email.`,
  });
}

export async function verifyRecoveryConfirm(c: Context<AppEnv>) {
  const p = agentOf(c);
  await mailboxOf(c);
  const body = await readBody(c);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const invalid = new ApiError(400, "invalid_code", "That code is wrong, expired, or was guessed too many times.", "Request a new code with POST /api/auth/verify-recovery/request.");
  await checkRate(c.env.DB, `tier-verify:${p.tokenId}`, 10, HOUR);
  if (!/^\d{6}$/.test(code)) throw invalid;
  const owner = (await c.env.DB.prepare("SELECT email FROM owners WHERE id = ?").bind(p.ownerId).first<{ email: string }>())!;
  const purpose = tierPurpose(p.tokenId);
  // Spend an attempt before comparing, in one statement, as owner verification does.
  const live = await c.env.DB
    .prepare("UPDATE owner_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ? AND expires_at > ? AND attempts < 5 RETURNING code_hash")
    .bind(owner.email, purpose, nowIso())
    .first<{ code_hash: string }>();
  if (!live || !safeEqual(live.code_hash, await sha256Hex(code))) throw invalid;
  const claimed = await c.env.DB.prepare("DELETE FROM owner_codes WHERE email = ? AND purpose = ? AND code_hash = ?").bind(owner.email, purpose, live.code_hash).run();
  if (!claimed.meta.changes) throw invalid;
  const shell = PLAN_QUOTAS.shell!;
  await c.env.DB.batch([
    // Raises a free plan to shell; never lowers a higher one.
    c.env.DB
      .prepare("UPDATE tokens SET v1_plan = 'shell', send_quota_daily = MAX(COALESCE(send_quota_daily, 0), ?), v2_changed_at = ? WHERE id = ? AND (v1_plan IS NULL OR v1_plan = 'free')")
      .bind(shell, nowIso(), p.tokenId),
    c.env.DB.prepare("UPDATE owners SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(nowIso(), p.ownerId),
  ]);
  const t = (await c.env.DB.prepare("SELECT v1_plan, send_quota_daily FROM tokens WHERE id = ?").bind(p.tokenId).first<{ v1_plan: string; send_quota_daily: number }>())!;
  return c.json({ ok: true, plan: t.v1_plan, daily_limit: t.send_quota_daily });
}
