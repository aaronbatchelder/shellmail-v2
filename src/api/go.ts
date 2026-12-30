// src/api/go.ts — the pages a human opens to approve an agent (proposal 5.3). GET only ever shows; every
// change is a POST, so a mail scanner that fetches the link approves nothing. The signup gate applies here
// as on POST /v2/owners: reserved domains, per-email and per-network limits (HMAC keys), the owner-mail budget.
import type { Context, Handler } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv } from "./app";
import { audit } from "../audit";
import { clientOf } from "../client";
import { getMailer, type Mailer } from "../mailer";
import { track } from "../metrics";
import { report } from "../sentry";
import { newSecret, randomString, sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { DAY, HOUR, takeRate } from "../lib/ratelimit";
import { ipBuckets, rateKeySecret } from "../lib/ratekeys";
import { isoIn, nowIso } from "../lib/time";
import { LINK_TTL_MS, VERIFY_TOKEN, parseUserCode } from "../start";
import { turnstile, turnstileMode, type TurnstileExpect } from "../turnstile";
import { errorBox, esc, paragraph, renderPage } from "../web/pages";
import { normEmail, rateLimitCodes, takeMailBudget } from "./owners";
import { funnel } from "./start";

// Approve-page attempts per session in a day: link requests (failed Turnstile and code checks included) and decisions.
const ATTEMPTS_PER_CODE = 10;
// Lookups of a /go link that matches nothing, per /24 or /48 in an hour: guessing links is slow.
const MISSES_PER_NETWORK = 30;
// And across everyone: past this, the pages answer 503 for an hour and the flood is reported once.
const MISSES_GLOBAL_PER_HOUR = 2000;

interface Session {
  id: string;
  user_code: string;
  email: string | null;
  client: string | null;
  country: string | null;
  owner_id: string;
  token_id: string;
  expires_at: string;
  link_sent_at: string | null;
  browser_hash: string | null;
}
const SESSION_COLUMNS = "s.id, s.user_code, s.email, s.client, s.country, s.owner_id, s.token_id, s.expires_at, s.link_sent_at, s.browser_hash";

const ipOf = (c: Context<AppEnv>) => c.req.header("CF-Connecting-IP") ?? "unknown";

class PageError extends Error {
  constructor(
    public status: number,
    public title: string,
    public text: string,
  ) {
    super(title);
  }
}

const notFound = () => new PageError(404, "Link not found", "This link has expired, was already used, or does not exist. Ask your agent to start again.");

// Errors become pages: an ApiError (rate limits, mailer_busy, ...) shows its message and next step.
export function pageRoute(handler: (c: Context<AppEnv>) => Promise<Response>): Handler<AppEnv> {
  return async (c) => {
    try {
      return await handler(c);
    } catch (error) {
      if (error instanceof PageError) return renderPage(error.title, paragraph(error.text), { status: error.status });
      if (error instanceof ApiError) return renderPage("Not now", errorBox(`${error.message} ${error.nextStep}`), { status: error.status });
      throw error;
    }
  };
}

async function countMiss(c: Context<AppEnv>): Promise<never> {
  if (!(await takeRate(c.env.DB, "go-miss-global", MISSES_GLOBAL_PER_HOUR, HOUR))) {
    track(c.env, "go_abuse", { kind: "miss_flood" });
    if (await takeRate(c.env.DB, "go-miss-flood-reported", 1, HOUR)) report.message("go_miss_flood");
    throw new PageError(503, "Busy", "Too many links that match nothing are being tried right now. Try again in an hour.");
  }
  const { wide } = await ipBuckets(ipOf(c), rateKeySecret(c.env));
  if (!(await takeRate(c.env.DB, `go-miss:${wide}`, MISSES_PER_NETWORK, HOUR))) {
    throw new PageError(429, "Too many tries", "Too many links that match nothing came from your network. Wait an hour and try again.");
  }
  throw notFound();
}

// The session behind /go/<token> (verify_url), found by the token's hash. The URL never holds the user code.
async function pendingSession(c: Context<AppEnv>): Promise<Session> {
  const token = c.req.param("token") ?? "";
  const s = VERIFY_TOKEN.test(token)
    ? await c.env.DB
        .prepare(`SELECT ${SESSION_COLUMNS} FROM start_sessions s WHERE s.verify_hash = ? AND s.status = 'pending' AND s.expires_at > ?`)
        .bind(await sha256Hex(token), nowIso())
        .first<Session>()
    : null;
  return s ?? countMiss(c);
}

// The human types the code their agent shows. No /go page shows it, so only someone who sees the agent can.
const typedCodeMatches = (s: Session, typed: string) => parseUserCode(typed) === s.user_code;
const WRONG_CODE = "That is not the code your agent shows. Check it and try again, or close this page.";

const codeField = () =>
  `<label for="confirm_code">Type the code your agent shows you</label>` +
  `<input id="confirm_code" name="confirm_code" autocomplete="off" required maxlength="12" placeholder="WXYZ-BCDF">`;

async function spendAttempt(c: Context<AppEnv>, s: Session): Promise<void> {
  if (!(await takeRate(c.env.DB, `go-code:${s.id}`, ATTEMPTS_PER_CODE, DAY))) {
    throw new PageError(429, "Too many tries", "This approval has been tried too many times today. Ask your agent to start again.");
  }
}

const unavailable = () =>
  new PageError(
    503,
    "Sign-in by link is not available",
    "This ShellMail server has no Turnstile keys, so it cannot send sign-in links. Sign up with POST /v2/owners instead, or ask whoever runs it to set TURNSTILE_SITE_KEY and TURNSTILE_SECRET.",
  );

// Never the code: the human must type it from what their own agent shows.
const describeAgent = (s: Session, existing = false) =>
  `<p>An agent${s.client ? ` (<code>${esc(s.client)}</code>)` : ""} asked ${existing ? "to be added to your ShellMail account" : "to use ShellMail"}.</p>` +
  (s.country ? paragraph(`The request came from country ${s.country}.`) : "");

const expectFor = (c: Context<AppEnv>, action: TurnstileExpect["action"]): TurnstileExpect => ({ hostname: new URL(c.req.url).hostname, action });

const widget = (c: Context<AppEnv>, action: TurnstileExpect["action"]) =>
  `<div class="cf-turnstile" data-sitekey="${esc(c.env.TURNSTILE_SITE_KEY!)}" data-action="${action}"></div>`;

// The browser that asked for the link gets a random cookie; the session keeps its hash. Approving from that
// browser needs nothing more. From anywhere else (another device, a mail scanner, the agent with curl) the
// approve page asks for Turnstile again.
const BROWSER_COOKIE = "__Host-shellmail_go";
const browserCookie = (value: string) => `${BROWSER_COOKIE}=${value}; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Lax`;

async function sameBrowser(c: Context<AppEnv>, s: Session): Promise<boolean> {
  const value = getCookie(c, BROWSER_COOKIE);
  return Boolean(value && s.browser_hash && /^[a-z2-7]{32}$/.test(value) && (await sha256Hex(value)) === s.browser_hash);
}

function startForm(c: Context<AppEnv>, s: Session, opts: { email?: string; error?: string; status?: number } = {}): Response {
  const mode = turnstileMode(c.env);
  // Only what the human typed: never an address from the agent.
  const email = opts.email ?? "";
  const body =
    describeAgent(s) +
    (opts.error ? errorBox(opts.error) : "") +
    // Posts back to this same /go/<token> address.
    `<form method="post">` +
    codeField() +
    `<label for="email">Your email</label>` +
    `<input id="email" name="email" type="email" autocomplete="email" required maxlength="254" value="${esc(email)}">` +
    (mode === "on" ? widget(c, "go-link") : "") +
    `<button type="submit">Send me a sign-in link</button></form>` +
    paragraph("We email you a link. Nothing is approved until you open it and press Approve. If you did not expect this, close this page.");
  return renderPage("Approve an agent", body, { status: opts.status, turnstile: mode === "on" });
}

export const showStart = pageRoute(async (c) => {
  const s = await pendingSession(c);
  if (turnstileMode(c.env) === "unavailable") throw unavailable();
  return startForm(c, s);
});

// The submitted form's text fields (files and repeated fields count as empty).
async function formOf(c: Context<AppEnv>): Promise<(name: string) => string> {
  const form = await c.req.parseBody();
  return (name) => {
    const v = form[name];
    return typeof v === "string" ? v : "";
  };
}

function linkMail(c: Context<AppEnv>, s: Session, token: string) {
  const url = `${new URL(c.req.url).origin}/go/link/${token}`;
  return {
    subject: "Approve your agent on ShellMail",
    text:
      // Never the code: every approval means typing the code the human's own agent shows.
      `An agent${s.client ? ` (${s.client})` : ""} asked to use ShellMail.\n\n` +
      `If that was your agent, open this link to approve or deny it:\n${url}\n\n` +
      "The link expires in 24 hours. If you did not ask for this, ignore this email: nothing happens until someone presses Approve.",
  };
}

const alreadySentElsewhere = () =>
  new PageError(
    409,
    "A sign-in link was already sent",
    "A sign-in link for this agent was already sent to another address. If that wasn't you, ask your agent to start again.",
  );

export const sendLink = pageRoute(async (c) => {
  const s = await pendingSession(c);
  await spendAttempt(c, s);
  const mode = turnstileMode(c.env);
  if (mode === "unavailable") throw unavailable();
  const field = await formOf(c);
  const typed = field("email");
  let email: string;
  try {
    email = normEmail(typed, c.env);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return startForm(c, s, { email: typed, error: `${error.message} ${error.nextStep}`, status: 400 });
  }
  if (mode === "on" && !(await turnstile.verify(c.env, field("cf-turnstile-response"), ipOf(c), expectFor(c, "go-link")))) {
    return startForm(c, s, { email, error: "The check that you are a person did not pass. Try again.", status: 403 });
  }
  // Checked before anything is claimed or sent: a wrong code leaves the session as it was (the attempt is spent).
  if (!typedCodeMatches(s, field("confirm_code"))) return startForm(c, s, { email, error: WRONG_CODE, status: 400 });
  // Once a link went to one address, no other address can get one: the approval stays with the first
  // email. The agent can start a new session.
  if (s.link_sent_at && s.email !== email) throw alreadySentElsewhere();
  await rateLimitCodes(c, email);
  // A blocked owner (scripts/block-owner.mjs) is sent nothing, with the same page as anyone else.
  if (await isBlockedEmail(c, email)) return checkYourEmail(email);
  let mailer: Mailer;
  try {
    mailer = getMailer(c.env);
  } catch (error) {
    track(c.env, "owner_code_email", { purpose: "link", result: "misconfigured" });
    throw error;
  }
  await takeMailBudget(c);
  const token = randomString(32);
  const browser = randomString(32);
  const [tokenHash, browserHash] = await Promise.all([sha256Hex(token), sha256Hex(browser)]);
  // Stored before it is mailed, so a mailed link always works. The session update is the lock that keeps
  // the session to one email, even for racing requests; the link row is written only if it applied.
  const [claimed] = await c.env.DB.batch([
    c.env.DB
      .prepare(
        "UPDATE start_sessions SET email = ?1, link_sent_at = COALESCE(link_sent_at, ?2), browser_hash = ?3 " +
          "WHERE id = ?4 AND status = 'pending' AND (link_sent_at IS NULL OR email = ?1)",
      )
      .bind(email, nowIso(), browserHash, s.id),
    // One live link per email: a newer one replaces it, for whichever session.
    c.env.DB
      .prepare(
        "INSERT INTO owner_codes (email, purpose, code_hash, expires_at, attempts, session_id) " +
          "SELECT ?1, 'link', ?2, ?3, 0, ?4 WHERE EXISTS (SELECT 1 FROM start_sessions WHERE id = ?4 AND browser_hash = ?5) " +
          "ON CONFLICT(email, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, session_id = excluded.session_id",
      )
      .bind(email, tokenHash, isoIn(LINK_TTL_MS), s.id, browserHash),
  ]);
  if (!claimed!.meta.changes) throw alreadySentElsewhere();
  try {
    await mailer.send({ to: email, ...linkMail(c, s, token) });
  } catch (error) {
    track(c.env, "owner_code_email", { purpose: "link", result: "failed" });
    // Undo, so the human can try again, with another address too if this was the first link.
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM owner_codes WHERE purpose = 'link' AND code_hash = ?").bind(tokenHash),
      c.env.DB
        .prepare("UPDATE start_sessions SET email = NULL, link_sent_at = NULL, browser_hash = NULL WHERE id = ? AND browser_hash = ? AND ?")
        .bind(s.id, browserHash, s.link_sent_at === null ? 1 : 0),
    ]);
    throw error;
  }
  track(c.env, "owner_code_email", { purpose: "link", result: "sent" });
  funnel(c.env, "link_sent", s.client);
  return checkYourEmail(email, { "Set-Cookie": browserCookie(browser) });
});

const checkYourEmail = (email: string, headers: Record<string, string> = {}) =>
  renderPage(
    "Check your email",
    paragraph(`We sent a sign-in link to ${email}. Open it in this browser to approve or deny the agent. It expires in 24 hours.`),
    { headers },
  );

const isBlockedEmail = async (c: Context<AppEnv>, email: string) =>
  (await c.env.DB.prepare("SELECT 1 FROM owners WHERE email = ? AND tier = 'blocked'").bind(email).first()) !== null;

// ---------------------------------------------------------------------------------------------
// The magic link: GET shows what would be approved, POST decides.
// ---------------------------------------------------------------------------------------------

const LINK_TOKEN = /^[a-z2-7]{32}$/;
const LINK_ATTEMPTS = 5;
const TOKENS_PER_HOUR = 20;
const PROBATION_MS = 24 * HOUR;
const NOTICE_TTL_MS = 30 * DAY;
const MAX_LIVE_TOKENS = 50;

type LinkedSession = Session & { link_email: string };

// The session a live link approves. The link must be the latest one sent for it (its email is the session's).
async function linkedSession(c: Context<AppEnv>, email: string, sessionId: string): Promise<LinkedSession | null> {
  const s = await c.env.DB
    .prepare(`SELECT ${SESSION_COLUMNS} FROM start_sessions s WHERE s.id = ? AND s.status = 'pending' AND s.expires_at > ? AND s.email = ?`)
    .bind(sessionId, nowIso(), email)
    .first<Session>();
  return s && { ...s, link_email: email };
}

async function linkHash(c: Context<AppEnv>): Promise<string | null> {
  const token = c.req.param("token") ?? "";
  return LINK_TOKEN.test(token) ? sha256Hex(token) : null;
}

export const showLink = pageRoute(async (c) => {
  const hash = await linkHash(c);
  const code = hash
    ? await c.env.DB
        .prepare("SELECT email, session_id FROM owner_codes WHERE purpose = 'link' AND code_hash = ? AND expires_at > ? AND attempts < ?")
        .bind(hash, nowIso(), LINK_ATTEMPTS)
        .first<{ email: string; session_id: string }>()
    : null;
  const s = code && (await linkedSession(c, code.email, code.session_id));
  if (!s) return countMiss(c);
  return linkForm(c, s);
});

async function linkForm(c: Context<AppEnv>, s: LinkedSession, opts: { error?: string; status?: number } = {}): Promise<Response> {
  const existing = await c.env.DB.prepare("SELECT 1 FROM owners WHERE email = ? AND tier = 'verified'").bind(s.link_email).first();
  const check = turnstileMode(c.env) === "on" && !(await sameBrowser(c, s));
  const body =
    describeAgent(s, Boolean(existing)) +
    (existing
      ? `<p class="error" role="alert"><strong>Someone may have sent you this link to get into your account.</strong> ` +
        `Approve only if your own agent asked for it just now and shows you a code. Approving gives that agent ` +
        `access to ShellMail on your account (${esc(s.link_email)}).</p>`
      : paragraph(`Approve creates your ShellMail account for ${s.link_email}, with this agent on it.`)) +
    (opts.error ? errorBox(opts.error) : "") +
    `<form method="post">` +
    codeField() +
    (check ? paragraph("This is not the browser that asked for the link, so please confirm you are a person.") + widget(c, "go-approve") : "") +
    `<button type="submit" name="action" value="approve">Approve</button>` +
    `<button type="submit" name="action" value="deny" formnovalidate>Deny</button></form>` +
    paragraph("Deny if you don't recognise the agent or the code: its token stops working at once.");
  return renderPage("Approve this agent?", body, { status: opts.status, turnstile: check });
}

export const decideLink = pageRoute(async (c) => {
  const hash = await linkHash(c);
  // Each POST spends one of the link's attempts first, in one statement, whatever it then asks for.
  const code = hash
    ? await c.env.DB
        .prepare("UPDATE owner_codes SET attempts = attempts + 1 WHERE purpose = 'link' AND code_hash = ? AND expires_at > ? AND attempts < ? RETURNING email, session_id")
        .bind(hash, nowIso(), LINK_ATTEMPTS)
        .first<{ email: string; session_id: string }>()
    : null;
  if (!code) return countMiss(c);
  const s = await linkedSession(c, code.email, code.session_id);
  if (!s) throw notFound();
  await spendAttempt(c, s);
  const field = await formOf(c);
  const action = field("action");
  const mode = turnstileMode(c.env);
  if (mode === "unavailable") throw unavailable();
  if (mode === "on" && !(await sameBrowser(c, s)) && !(await turnstile.verify(c.env, field("cf-turnstile-response"), ipOf(c), expectFor(c, "go-approve")))) {
    return linkForm(c, s, { error: "The check that you are a person did not pass. Try again.", status: 403 });
  }
  if (action === "deny") return denySession(c, s);
  if (action === "approve") return approveSession(c, s, field("confirm_code"));
  throw new PageError(400, "Choose Approve or Deny", "Go back and press Approve or Deny.");
});

// Statements after the first run only if the first marked the session with this request's nonce, so two
// decisions racing on one session can't both apply. Binds ?1: session id, ?2: nonce.
const DECIDED = "EXISTS (SELECT 1 FROM start_sessions WHERE id = ?1 AND decision_id = ?2)";

async function denySession(c: Context<AppEnv>, s: LinkedSession): Promise<Response> {
  const db = c.env.DB;
  const now = nowIso();
  const nonce = randomString(16);
  const [decided] = await db.batch([
    db.prepare("UPDATE start_sessions SET status = 'denied', decision_id = ?2 WHERE id = ?1 AND status = 'pending' AND expires_at > ?3").bind(s.id, nonce, now),
    db.prepare(`UPDATE tokens SET revoked_at = ?3 WHERE id = ?4 AND revoked_at IS NULL AND ${DECIDED}`).bind(s.id, nonce, now, s.token_id),
    // Retention purges the unclaimed owner, its inboxes and its session on its next run.
    db.prepare(`UPDATE owners SET unclaimed_expires_at = ?3 WHERE id = ?4 AND tier = 'unclaimed' AND ${DECIDED}`).bind(s.id, nonce, now, s.owner_id),
    db.prepare(`UPDATE inboxes SET expires_at = ?3 WHERE owner_id = ?4 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?3) AND ${DECIDED}`).bind(s.id, nonce, now, s.owner_id),
    db.prepare(`DELETE FROM owner_codes WHERE purpose = 'link' AND session_id = ?1 AND ${DECIDED}`).bind(s.id, nonce),
  ]);
  if (!decided!.meta.changes) throw notFound();
  funnel(c.env, "denied", s.client);
  return renderPage("Denied", paragraph("The agent's token no longer works. You can close this page."));
}

async function approveSession(c: Context<AppEnv>, s: LinkedSession, confirmCode: string): Promise<Response> {
  // A link sent before the owner was blocked: whoever holds it has already proved they read that mailbox.
  if (await isBlockedEmail(c, s.link_email)) {
    throw new PageError(403, "This account is blocked", "The ShellMail account for this email is blocked, so it can't approve agents.");
  }
  // Every approval, new account or existing: no page shows the code, so only someone who sees the
  // requesting agent can type it.
  if (!typedCodeMatches(s, confirmCode)) {
    return linkForm(c, s, { error: "That is not the code your agent shows. Check it, or press Deny.", status: 400 });
  }
  const existing = await c.env.DB.prepare("SELECT id FROM owners WHERE email = ? AND tier = 'verified'").bind(s.link_email).first<string>("id");
  return existing ? addToOwner(c, s, existing) : createOwnerFrom(c, s);
}

// The email has an owner: the session's token (and its demo inbox) move to that owner. Its owner key is
// neither rotated nor shown, so a link can never hand over an existing account.
async function addToOwner(c: Context<AppEnv>, s: LinkedSession, ownerId: string): Promise<Response> {
  const db = c.env.DB;
  const tooMany = () => new ApiError(429, "too_many_tokens", `This account already has ${MAX_LIVE_TOKENS} live agent tokens.`, "Revoke tokens you no longer use with DELETE /v2/tokens/{id}, then open the link again.");
  // The same limits as POST /v2/tokens: this mints the owner a token.
  const live = await db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE owner_id = ? AND revoked_at IS NULL").bind(ownerId).first<number>("n");
  if (live !== null && live >= MAX_LIVE_TOKENS) throw tooMany();
  await checkRateOrThrow(c, `token:${ownerId}`);
  // The owner is told by mail, so the mail must be possible first: without the notice, no approval.
  const mailer = getMailer(c.env);
  await takeMailBudget(c);
  const now = nowIso();
  const nonce = randomString(16);
  const notice = randomString(32);
  const [decided] = await db.batch([
    db
      .prepare(
        "UPDATE start_sessions SET status = 'approved', approved_at = ?3, decision_id = ?2, owner_id = ?4 WHERE id = ?1 AND status = 'pending' AND expires_at > ?3 " +
          "AND (SELECT COUNT(*) FROM tokens WHERE owner_id = ?4 AND revoked_at IS NULL) < ?5",
      )
      .bind(s.id, nonce, now, ownerId, MAX_LIVE_TOKENS),
    db
      .prepare(`UPDATE tokens SET owner_id = ?3, probation_until = ?6, notice_hash = ?7, notice_expires_at = ?8 WHERE id = ?4 AND owner_id = ?5 AND ${DECIDED}`)
      .bind(s.id, nonce, ownerId, s.token_id, s.owner_id, isoIn(PROBATION_MS), await sha256Hex(notice), isoIn(NOTICE_TTL_MS)),
    db.prepare(`UPDATE inboxes SET owner_id = ?3 WHERE owner_id = ?4 AND ${DECIDED}`).bind(s.id, nonce, ownerId, s.owner_id),
    db.prepare(`DELETE FROM audit_log WHERE owner_id = ?3 AND ${DECIDED}`).bind(s.id, nonce, s.owner_id),
    db.prepare(`DELETE FROM owners WHERE id = ?3 AND tier = 'unclaimed' AND ${DECIDED}`).bind(s.id, nonce, s.owner_id),
    db.prepare(`DELETE FROM owner_codes WHERE purpose = 'link' AND session_id = ?1 AND ${DECIDED}`).bind(s.id, nonce),
  ]);
  if (!decided!.meta.changes) {
    const live = await db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE owner_id = ? AND revoked_at IS NULL").bind(ownerId).first<number>("n");
    throw live !== null && live >= MAX_LIVE_TOKENS ? tooMany() : notFound();
  }
  await audit(db, { ownerId, tokenId: s.token_id, action: "owner.agent_added", target: s.token_id, result: "ok" });
  // After the commit. A failed send leaves the agent on probation; the owner still sees it in GET /v2/tokens.
  try {
    await mailer.send({ to: s.link_email, ...noticeMail(c, s, notice, now) });
    track(c.env, "owner_code_email", { purpose: "notice", result: "sent" });
  } catch (error) {
    track(c.env, "owner_code_email", { purpose: "notice", result: "failed" });
    console.error("agent_notice_failed", JSON.stringify({ token_id: s.token_id, error: error instanceof Error ? error.name : typeof error }));
  }
  funnel(c.env, "approved", s.client);
  const agent = s.client ? `<code>${esc(s.client)}</code>` : "your agent";
  return renderPage(
    "Agent added",
    `<p>Added agent ${agent} to your account. It picks up its token by itself.</p>` +
      paragraph(
        "We also emailed you a notice. For 24 hours, or until you confirm it from that email, this agent can hold at most 3 inboxes. " +
          "The email's link can revoke it. Your owner key is unchanged.",
      ),
  );
}

async function checkRateOrThrow(c: Context<AppEnv>, key: string): Promise<void> {
  if (!(await takeRate(c.env.DB, key, TOKENS_PER_HOUR, HOUR))) {
    throw new ApiError(429, "rate_limited", "This account has added too many agent tokens in the last hour.", "Wait up to 60 minutes and open the link again.");
  }
}

// A new email: the unclaimed owner becomes the real one in place, keeping its token and inbox. Its owner
// key is made here and shown on this page once. It never reaches the agent.
async function createOwnerFrom(c: Context<AppEnv>, s: LinkedSession): Promise<Response> {
  const db = c.env.DB;
  const ownerKey = newSecret("smo");
  const now = nowIso();
  const nonce = randomString(16);
  let decided: D1Result;
  try {
    [decided] = (await db.batch([
      db
        .prepare(
          "UPDATE start_sessions SET status = 'approved', approved_at = ?3, decision_id = ?2 WHERE id = ?1 AND status = 'pending' AND expires_at > ?3 " +
            "AND EXISTS (SELECT 1 FROM owners WHERE id = ?4 AND tier = 'unclaimed')",
        )
        .bind(s.id, nonce, now, s.owner_id),
      db
        .prepare(
          "UPDATE owners SET email = ?3, email_verified_at = ?4, owner_key_hash = ?5, tier = 'verified', unclaimed_expires_at = NULL, settings_json = NULL " +
            `WHERE id = ?6 AND tier = 'unclaimed' AND ${DECIDED}`,
        )
        .bind(s.id, nonce, s.link_email, now, await sha256Hex(ownerKey), s.owner_id),
      db.prepare(`DELETE FROM owner_codes WHERE purpose = 'link' AND session_id = ?1 AND ${DECIDED}`).bind(s.id, nonce),
    ])) as [D1Result];
  } catch (error) {
    // The email got an owner between the check and here: the transaction is undone, and a retry adds the agent instead.
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
      throw new PageError(409, "Try again", "This email was just signed up. Open the link again to add the agent to that account.");
    }
    throw error;
  }
  if (!decided.meta.changes) throw notFound();
  await audit(db, { ownerId: s.owner_id, action: "owner.signup", result: "ok", detail: { via: "start" } });
  track(c.env, "owner_signup", { intended_use: "unset", client: clientOf(s.client ?? undefined) });
  funnel(c.env, "approved", s.client);
  return renderPage(
    "You're signed up",
    paragraph(`Your ShellMail account for ${s.link_email} is ready, and your agent can use it now. It picks up its token by itself.`) +
      `<p>Your owner key, shown once. Store it in a password manager: it is not shown again.</p>` +
      `<p class="key">${esc(ownerKey)}</p>` +
      paragraph("The owner key manages your agents' tokens and settings. Never give it to an agent."),
  );
}

// ---------------------------------------------------------------------------------------------
// The notice to an existing owner that an agent was added to their account, with a revoke link.
// ---------------------------------------------------------------------------------------------

function noticeMail(c: Context<AppEnv>, s: LinkedSession, token: string, at: string) {
  const url = `${new URL(c.req.url).origin}/go/notice/${token}`;
  return {
    subject: "An agent was added to your ShellMail account",
    text:
      `An agent${s.client ? ` (${s.client})` : ""} was added to your ShellMail account at ${at} (UTC), approved from a sign-in link sent to this address.` +
      (s.country ? ` The agent's request came from country ${s.country}.` : "") +
      `\n\nIf that was you, confirm it here; until you do, for 24 hours, it can hold at most 3 inboxes. If it wasn't you, revoke it here:\n${url}\n\n` +
      "You can also revoke it at any time with your owner key (DELETE /v2/tokens/{id}).",
  };
}

interface NoticeToken {
  id: string;
  owner_id: string;
  probation_until: string | null;
}

async function noticeToken(c: Context<AppEnv>): Promise<NoticeToken> {
  const token = c.req.param("token") ?? "";
  const row = LINK_TOKEN.test(token)
    ? await c.env.DB
        .prepare(
          "SELECT id, owner_id, probation_until FROM tokens WHERE notice_hash = ? AND notice_expires_at > ? AND revoked_at IS NULL",
        )
        .bind(await sha256Hex(token), nowIso())
        .first<NoticeToken>()
    : null;
  return row ?? countMiss(c);
}

function noticeForm(c: Context<AppEnv>, t: NoticeToken, opts: { error?: string; status?: number } = {}): Response {
  const check = turnstileMode(c.env) === "on";
  const body =
    paragraph(`An agent was added to your account through a sign-in link (token ${t.id}).`) +
    (t.probation_until && t.probation_until > nowIso() ? paragraph("Until you confirm it, it can hold at most 3 inboxes.") : "") +
    (opts.error ? errorBox(opts.error) : "") +
    `<form method="post">` +
    (check ? widget(c, "go-notice") : "") +
    `<button type="submit" name="action" value="revoke">Revoke this agent</button>` +
    `<button type="submit" name="action" value="keep">It was me: keep it</button></form>`;
  return renderPage("An agent was added to your account", body, { status: opts.status, turnstile: check });
}

export const showNotice = pageRoute(async (c) => noticeForm(c, await noticeToken(c)));

export const decideNotice = pageRoute(async (c) => {
  const t = await noticeToken(c);
  const field = await formOf(c);
  const action = field("action");
  if (action === "revoke") {
    // Revoking is always safe, whoever asks: no check stands in its way.
    // The agent may not have been the owner's: its inboxes end now too, unless another live token uses them.
    const now = nowIso();
    await c.env.DB.batch([
      c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(now, t.id),
      c.env.DB
        .prepare(
          "UPDATE inboxes SET expires_at = ?1 WHERE owner_id = ?2 AND deleted_at IS NULL AND (created_by_token = ?3 OR assigned_token = ?3) " +
            "AND (expires_at IS NULL OR expires_at > ?1) " +
            "AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.id IN (inboxes.created_by_token, inboxes.assigned_token) AND t.revoked_at IS NULL)",
        )
        .bind(now, t.owner_id, t.id),
    ]);
    await audit(c.env.DB, { ownerId: t.owner_id, action: "token.revoked", target: t.id, result: "ok", detail: { via: "notice" } });
    return renderPage("Agent revoked", paragraph("Its token no longer works. You can close this page."));
  }
  if (action === "keep") {
    // Keeping lifts the probation, so a mail scanner submitting the form must not be able to. Fails closed
    // when Turnstile should be on but isn't configured, like the other /go forms.
    const mode = turnstileMode(c.env);
    if (mode === "unavailable") throw unavailable();
    if (mode === "on" && !(await turnstile.verify(c.env, field("cf-turnstile-response"), ipOf(c), expectFor(c, "go-notice")))) {
      return noticeForm(c, t, { error: "The check that you are a person did not pass. Try again.", status: 403 });
    }
    await c.env.DB.prepare("UPDATE tokens SET probation_until = NULL WHERE id = ?").bind(t.id).run();
    await audit(c.env.DB, { ownerId: t.owner_id, action: "owner.agent_confirmed", target: t.id, result: "ok" });
    return renderPage("Agent kept", paragraph("It now has full Sandbox limits. You can still revoke it from this email's link."));
  }
  throw new PageError(400, "Choose Revoke or Keep", "Go back and press one of the buttons.");
});
