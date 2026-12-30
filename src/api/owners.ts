// src/api/owners.ts
import type { Context } from "hono";
import type { AppEnv } from "./app";
import type { Env } from "../env";
import { audit } from "../audit";
import { CLIENT_HEADER, clientOf } from "../client";
import { getMailer, type Mailer } from "../mailer";
import { track } from "../metrics";
import { newId, newSecret, randomCode6, safeEqual, sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { SPECIAL_USE_TLDS, hostMatches, isValidHost } from "../lib/domains";
import { readBody } from "../lib/http";
import { turnstile, turnstileMode, type TurnstileExpect } from "../turnstile";
import { DAY, HOUR, checkRate, rateFreesAt, takeRate } from "../lib/ratelimit";
import { emailRateKey, ipBuckets, rateKeySecret } from "../lib/ratekeys";
import { isoIn, nowIso } from "../lib/time";

// ASCII only: a mail system may fold Unicode look-alikes (fullwidth letters, long s, soft hyphen, zero-width
// space, the ideographic full stop) into another domain, ours included, after this check has passed.
// The local part is RFC 5322 atext and dots, apostrophes allowed (o'brien@), without '%' or '!' (old source routing and UUCP bang paths).
// No comments, quotes, brackets or address literals anywhere.
const LOCAL_RE = /^[a-z0-9#$&'*+\-./=?^_`{|}~]{1,64}$/;
const INTENDED_USES = ["codes", "reading", "sending"] as const;
type Purpose = "signup" | "recover";
// The 6-digit codes verify reads. Magic links (purpose 'link', src/api/go.ts) share the table but not this path.
const CODE_PURPOSES = "purpose IN ('signup', 'recover')";

// Our own inboxes can receive the code mail, so an agent could sign itself up as a new owner with one.
function reservedEmailDomain(domain: string, env: Env): boolean {
  if (SPECIAL_USE_TLDS.includes(domain.slice(domain.lastIndexOf(".") + 1))) return true;
  const extra = (env.RESERVED_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
  return [env.DOMAIN, env.TRY_DOMAIN?.trim().toLowerCase(), ...extra].some((d) => d && hostMatches(domain, d));
}

export function normEmail(v: unknown, env: Env): string {
  const email = typeof v === "string" ? v.trim().toLowerCase() : "";
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1);
  if (at < 1 || !LOCAL_RE.test(email.slice(0, at)) || !isValidHost(domain)) {
    throw new ApiError(400, "invalid_email", "That is not a valid email address.", "Send {\"email\": \"you@example.com\"}.");
  }
  if (reservedEmailDomain(domain, env)) {
    throw new ApiError(400, "invalid_email", "Use your own email, not a ShellMail address.", "Sign up with an address a person reads, like you@yourcompany.com.");
  }
  return email;
}

// Per hour, per requester: the narrow bucket is one /32 or /64, the wide one its /24 or /48. Wide is 4x narrow,
// so a few people behind one network are not blocked by one another, while one /48 cannot fan out into
// 65,536 /64s of full allowance.
const CODE_IP_LIMIT = 20;
const VERIFY_IP_LIMIT = 30;
const WIDE_FACTOR = 4;

async function rateLimitIp(c: Context<AppEnv>, name: "code" | "verify", limit: number): Promise<void> {
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  const { narrow, wide } = await ipBuckets(ip, rateKeySecret(c.env));
  await checkRate(c.env.DB, `${name}-ip:${narrow}`, limit, HOUR);
  await checkRate(c.env.DB, `${name}-net:${wide}`, limit * WIDE_FACTOR, HOUR);
}

export async function rateLimitCodes(c: Context<AppEnv>, email: string): Promise<void> {
  // IP first, so a blocked IP cannot go on using up other people's per-email allowance.
  await rateLimitIp(c, "code", CODE_IP_LIMIT);
  const who = await emailRateKey(rateKeySecret(c.env), email);
  await checkRate(c.env.DB, `code:${who}`, 5, HOUR);
  await checkRate(c.env.DB, `code-day:${who}`, 10, DAY);
}

// All code mail, across every owner, in any 24 hours. The default stays under Resend Free's 100 a day.
const OWNER_MAIL_KEY = "owner-mail";
const DEFAULT_OWNER_MAIL_DAILY_CAP = 80;

function ownerMailCap(env: Env): number {
  const raw = env.OWNER_MAIL_DAILY_CAP?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_OWNER_MAIL_DAILY_CAP;
}

async function mailerBusy(db: D1Database, cap: number): Promise<ApiError> {
  const freesAt = await rateFreesAt(db, OWNER_MAIL_KEY, DAY, cap);
  const hours = Math.max(1, Math.ceil(((freesAt ?? Date.now() + DAY) - Date.now()) / HOUR));
  return new ApiError(503, "mailer_busy", "We have sent as many code emails today as we can.", `Try again in ${hours} hour${hours === 1 ? "" : "s"}.`, {
    retry_after_hours: hours,
  });
}

// Held-mail digests (src/held-digest.ts) have their own daily cap, HELD_DIGEST_DAILY_CAP (default 20), and never
// more than a quarter of OWNER_MAIL_DAILY_CAP, so signup, sign-in and recovery mail always keeps three quarters.
const DIGEST_KEY = "held-digest";
const DEFAULT_HELD_DIGEST_DAILY_CAP = 20;

export function heldDigestCap(env: Env): number {
  const raw = env.HELD_DIGEST_DAILY_CAP?.trim();
  const n = raw ? Number(raw) : NaN;
  const own = Number.isInteger(n) && n >= 0 ? n : DEFAULT_HELD_DIGEST_DAILY_CAP;
  return Math.min(own, Math.floor(ownerMailCap(env) / 4));
}

// One digest email: spends from the digest cap, then from the owner mail budget. False when either is spent.
// The digest slot is taken only while owner mail has room, and given back if owner mail was spent in between:
// a saturated owner mail budget must not use up the digest cap on digests that were never sent.
export async function spendDigestMail(env: Env): Promise<boolean> {
  const digestCap = heldDigestCap(env);
  const mailCap = ownerMailCap(env);
  if (digestCap < 1 || mailCap < 1) return false;
  const since = new Date(Date.now() - DAY).toISOString();
  const res = await env.DB
    .prepare(
      "INSERT INTO rate_events (key, ts) SELECT ?1, ?2 " +
        "WHERE (SELECT COUNT(*) FROM rate_events WHERE key = ?1 AND ts >= ?3) < ?4 " +
        "AND (SELECT COUNT(*) FROM rate_events WHERE key = ?5 AND ts >= ?3) < ?6",
    )
    .bind(DIGEST_KEY, nowIso(), since, digestCap, OWNER_MAIL_KEY, mailCap)
    .run();
  if (!res.meta.changes) return false;
  if (await takeRate(env.DB, OWNER_MAIL_KEY, mailCap, DAY)) return true;
  await env.DB.prepare("DELETE FROM rate_events WHERE rowid = ?").bind(res.meta.last_row_id).run();
  return false;
}

// Spent in one statement, so parallel requests cannot pass the cap.
export async function takeMailBudget(c: Context<AppEnv>): Promise<void> {
  const cap = ownerMailCap(c.env);
  if (!(await takeRate(c.env.DB, OWNER_MAIL_KEY, cap, DAY))) throw await mailerBusy(c.env.DB, cap);
}

// `budgetTaken`: the caller already spent this mail's budget slot.
async function issueCode(c: Context<AppEnv>, email: string, purpose: Purpose, budgetTaken = false): Promise<void> {
  let mailer: Mailer;
  try {
    mailer = getMailer(c.env);
  } catch (error) {
    track(c.env, "owner_code_email", { purpose, result: "misconfigured" });
    throw error;
  }
  if (!budgetTaken) await takeMailBudget(c);
  const code = randomCode6();
  const what = purpose === "signup" ? "setup" : "recovery";
  try {
    await mailer.send({
      to: email,
      subject: `Your ShellMail ${what} code`,
      text: `Your ShellMail ${what} code is ${code}. It expires in 15 minutes. If you did not ask for this, ignore this email.`,
    });
  } catch (error) {
    track(c.env, "owner_code_email", { purpose, result: "failed" });
    throw error;
  }
  track(c.env, "owner_code_email", { purpose, result: "sent" });
  // Stored only once the email is accepted: a resend that fails leaves the delivered code (and its spent attempts) as it was.
  await c.env.DB
    .prepare(
      "INSERT INTO owner_codes (email, purpose, code_hash, expires_at, attempts) VALUES (?, ?, ?, ?, 0) " +
        "ON CONFLICT(email, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0",
    )
    .bind(email, purpose, await sha256Hex(code), isoIn(15 * 60_000))
    .run();
}

async function ownerFor(db: D1Database, email: string): Promise<{ id: string; tier: string } | null> {
  return db.prepare("SELECT id, tier FROM owners WHERE email = ?").bind(email).first<{ id: string; tier: string }>();
}

// A blocked owner (scripts/block-owner.mjs) is never sent a code and can't verify one: it can't sign in again.
const isBlocked = (o: { tier: string } | null) => o?.tier === "blocked";

// Both routes below send mail and spend the owner-mail budget, so they need Turnstile, as the /go pages do.
// The token comes from the /signup or /recover page (src/api/owner-pages.ts), or, for a page of your own on
// this hostname, in the JSON body as `turnstile_token` or the CF-Turnstile-Response header.
export type OwnerAction = Extract<TurnstileExpect["action"], "owner-signup" | "owner-recover">;
const PAGE_FOR: Record<OwnerAction, string> = { "owner-signup": "/signup", "owner-recover": "/recover" };

// A real mailer without Turnstile keys sends no owner mail at all (src/turnstile.ts, docs/deploy.md).
export const ownerMailUnavailable = () =>
  new ApiError(
    503,
    "turnstile_unavailable",
    "This ShellMail server has no Turnstile keys, so it cannot send sign-up or recovery codes.",
    "Ask whoever runs it to set TURNSTILE_SITE_KEY and TURNSTILE_SECRET (docs/deploy.md).",
  );

export function refuseWithoutTurnstile(c: Context<AppEnv>): void {
  if (turnstileMode(c.env) === "unavailable") throw ownerMailUnavailable();
}

// True when the check passed, or is not needed (memory mailer, no keys: tests and local dev).
export async function passesTurnstile(c: Context<AppEnv>, token: string, action: OwnerAction): Promise<boolean> {
  const mode = turnstileMode(c.env);
  if (mode === "unavailable") throw ownerMailUnavailable();
  if (mode === "dev") return true;
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  return turnstile.verify(c.env, token, ip, { hostname: new URL(c.req.url).hostname, action });
}

async function requireTurnstile(c: Context<AppEnv>, body: Record<string, unknown>, action: OwnerAction): Promise<void> {
  const token = typeof body.turnstile_token === "string" ? body.turnstile_token : (c.req.header("CF-Turnstile-Response") ?? "");
  if (await passesTurnstile(c, token, action)) return;
  const page = `${new URL(c.req.url).origin}${PAGE_FOR[action]}`;
  throw new ApiError(
    403,
    "turnstile_failed",
    "The check that you are a person did not pass.",
    `Open ${page} in a browser and ask for the code there. Agents: start with POST /v2/start instead.`,
  );
}

// The answer is the same either way, so signup does not reveal which emails have accounts (or blocked ones).
export async function sendSignupCode(c: Context<AppEnv>, email: string): Promise<void> {
  await rateLimitCodes(c, email);
  const owner = await ownerFor(c.env.DB, email);
  if (!isBlocked(owner)) await issueCode(c, email, owner ? "recover" : "signup");
}

export async function sendRecoveryCode(c: Context<AppEnv>, email: string): Promise<void> {
  await rateLimitCodes(c, email);
  // Spent before answering and whether or not the account exists, so neither the answer nor the budget
  // left for the next request shows which emails have accounts.
  await takeMailBudget(c);
  // Runs after the response, so neither timing nor a mail failure shows whether the account exists.
  c.executionCtx.waitUntil(
    (async () => {
      const owner = await ownerFor(c.env.DB, email);
      if (owner && !isBlocked(owner)) await issueCode(c, email, "recover", true);
    })().catch((err) => console.error("recover_code_failed", err)),
  );
}

// Checked in this order: Turnstile configured, a valid email, then the Turnstile token, and only then the
// rate limits and the mail budget, so a request without a passing token spends neither.
export async function createOwner(c: Context<AppEnv>) {
  const body = await readBody(c);
  refuseWithoutTurnstile(c);
  const email = normEmail(body.email, c.env);
  await requireTurnstile(c, body, "owner-signup");
  await sendSignupCode(c, email);
  return c.json(
    { status: "code_sent", message: "We sent a 6-digit code to that email.", next_step: "POST /v2/owners/verify with the email and the code." },
    202,
  );
}

export async function recoverOwner(c: Context<AppEnv>) {
  const body = await readBody(c);
  refuseWithoutTurnstile(c);
  const email = normEmail(body.email, c.env);
  await requireTurnstile(c, body, "owner-recover");
  await sendRecoveryCode(c, email);
  return c.json({ status: "code_sent_if_account_exists", next_step: "POST /v2/owners/verify with the email and the code." }, 202);
}

export async function verifyOwner(c: Context<AppEnv>) {
  const body = await readBody(c);
  const email = normEmail(body.email, c.env);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const intended = INTENDED_USES.find((u) => u === body.intended_use) ?? null;
  const invalid = new ApiError(400, "invalid_code", "That code is wrong, expired, or was guessed too many times.", "Request a new code with POST /v2/owners.");

  await rateLimitIp(c, "verify", VERIFY_IP_LIMIT);
  // Input that cannot be a code is not a guess, so it costs no attempt.
  if (!/^\d{6}$/.test(code)) throw invalid;

  // Spend an attempt before comparing, in one statement, so parallel guesses cannot pass the limit of 5.
  const now = nowIso();
  const live = await c.env.DB
    .prepare(`UPDATE owner_codes SET attempts = attempts + 1 WHERE email = ? AND ${CODE_PURPOSES} AND expires_at > ? AND attempts < 5 RETURNING code_hash`)
    .bind(email, now)
    .all<{ code_hash: string }>();
  const hash = await sha256Hex(code);
  const hit = live.results.find((r) => safeEqual(r.code_hash, hash));
  if (!hit) throw invalid;
  // Only the request that deletes the row may use the code.
  const claimed = await c.env.DB.prepare(`DELETE FROM owner_codes WHERE email = ? AND ${CODE_PURPOSES} AND code_hash = ?`).bind(email, hit.code_hash).run();
  if (!claimed.meta.changes) throw invalid;
  await c.env.DB.prepare(`DELETE FROM owner_codes WHERE email = ? AND ${CODE_PURPOSES}`).bind(email).run();

  const owner = await ownerFor(c.env.DB, email);
  // A code issued before the owner was blocked is spent above and worth nothing.
  if (isBlocked(owner)) throw invalid;
  const ownerKey = newSecret("smo");
  const ownerKeyHash = await sha256Hex(ownerKey);
  const existing = owner?.id ?? null;

  if (existing) {
    await c.env.DB.prepare("UPDATE owners SET owner_key_hash = ? WHERE id = ?").bind(ownerKeyHash, existing).run();
    await audit(c.env.DB, { ownerId: existing, action: "owner.recover", result: "ok" });
    return c.json({ owner_key: ownerKey, message: "New owner key issued. The old one no longer works. Agent tokens are unchanged." });
  }

  const ownerId = newId("own");
  const agentToken = newSecret("sma");
  const tokenId = newId("tok");
  await c.env.DB.batch([
    c.env.DB
      .prepare("INSERT INTO owners (id, email, email_verified_at, owner_key_hash, intended_use, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(ownerId, email, now, ownerKeyHash, intended, now),
    c.env.DB
      .prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, label, created_at) VALUES (?, ?, ?, 'sandbox', 'default', ?)")
      .bind(tokenId, ownerId, await sha256Hex(agentToken), now),
  ]);
  await audit(c.env.DB, { ownerId, action: "owner.signup", result: "ok" });
  // Aggregate counts only (spec section 4); the answer itself stays on the owner's record.
  track(c.env, "owner_signup", { intended_use: intended ?? "unset", client: clientOf(c.req.header(CLIENT_HEADER)) });

  const note =
    intended === "reading" || intended === "sending"
      ? "Reading and sending profiles are coming in a later release. Your first token is Sandbox: verification codes and links only."
      : undefined;
  return c.json({ owner_key: ownerKey, agent_token: agentToken, profile: "sandbox", ...(note ? { note } : {}) });
}
