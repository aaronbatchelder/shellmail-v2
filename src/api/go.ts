// src/api/go.ts — the pages a human opens to approve an agent (proposal 5.3). GET only ever shows; every
// change is a POST, so a mail scanner that fetches the link approves nothing. The signup gate applies here
// as on POST /v2/owners: reserved domains, per-email and per-network limits (HMAC keys), the owner-mail budget.
import type { Context, Handler } from "hono";
import type { AppEnv } from "./app";
import { getMailer, type Mailer } from "../mailer";
import { track } from "../metrics";
import { randomString, sha256Hex } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { DAY, HOUR, takeRate } from "../lib/ratelimit";
import { ipBuckets, rateKeySecret } from "../lib/ratekeys";
import { isoIn, nowIso } from "../lib/time";
import { LINK_TTL_MS, formatUserCode, parseUserCode } from "../start";
import { turnstile, turnstileMode } from "../turnstile";
import { errorBox, esc, paragraph, renderPage } from "../web/pages";
import { normEmail, rateLimitCodes, takeMailBudget } from "./owners";
import { funnel } from "./start";

// Approve-page attempts per user code in a day: link requests (failed Turnstile checks included) and decisions.
const ATTEMPTS_PER_CODE = 10;
// Lookups of a code or link that matches nothing, per /24 or /48 in an hour: guessing codes is slow.
const MISSES_PER_NETWORK = 30;

interface Session {
  id: string;
  user_code: string;
  email: string | null;
  client: string | null;
  country: string | null;
  owner_id: string;
  token_id: string;
  expires_at: string;
}
const SESSION_COLUMNS = "s.id, s.user_code, s.email, s.client, s.country, s.owner_id, s.token_id, s.expires_at";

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

const notFound = () => new PageError(404, "Link not found", "This code or link has expired, was already used, or does not exist. Ask your agent to start again.");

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
  const { wide } = await ipBuckets(ipOf(c), rateKeySecret(c.env));
  if (!(await takeRate(c.env.DB, `go-miss:${wide}`, MISSES_PER_NETWORK, HOUR))) {
    throw new PageError(429, "Too many tries", "Too many codes or links that match nothing came from your network. Wait an hour and try again.");
  }
  throw notFound();
}

async function pendingSession(c: Context<AppEnv>): Promise<Session> {
  const code = parseUserCode(c.req.param("code") ?? "");
  const s = code
    ? await c.env.DB
        .prepare(`SELECT ${SESSION_COLUMNS} FROM start_sessions s WHERE s.user_code = ? AND s.status = 'pending' AND s.expires_at > ?`)
        .bind(code, nowIso())
        .first<Session>()
    : null;
  return s ?? countMiss(c);
}

async function spendAttempt(c: Context<AppEnv>, s: Session): Promise<void> {
  if (!(await takeRate(c.env.DB, `go-code:${s.id}`, ATTEMPTS_PER_CODE, DAY))) {
    throw new PageError(429, "Too many tries", "This code has been tried too many times today. Ask your agent to start again.");
  }
}

const unavailable = () =>
  new PageError(
    503,
    "Sign-in by link is not available",
    "This ShellMail server has no Turnstile keys, so it cannot send sign-in links. Sign up with POST /v2/owners instead, or ask whoever runs it to set TURNSTILE_SITE_KEY and TURNSTILE_SECRET.",
  );

const describeAgent = (s: Session) =>
  `<p>An agent${s.client ? ` (<code>${esc(s.client)}</code>)` : ""} asked to use ShellMail. Check that your agent shows this code:</p>` +
  `<p class="code">${esc(formatUserCode(s.user_code))}</p>` +
  (s.country ? paragraph(`The request came from country ${s.country}.`) : "");

function startForm(c: Context<AppEnv>, s: Session, opts: { email?: string; error?: string; status?: number } = {}): Response {
  const mode = turnstileMode(c.env);
  const email = opts.email ?? s.email ?? "";
  const body =
    describeAgent(s) +
    (opts.error ? errorBox(opts.error) : "") +
    `<form method="post" action="/go/${esc(formatUserCode(s.user_code))}">` +
    `<label for="email">Your email</label>` +
    `<input id="email" name="email" type="email" autocomplete="email" required maxlength="254" value="${esc(email)}">` +
    (mode === "on" ? `<div class="cf-turnstile" data-sitekey="${esc(c.env.TURNSTILE_SITE_KEY!)}"></div>` : "") +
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
      `An agent${s.client ? ` (${s.client})` : ""} asked to use ShellMail with the code ${formatUserCode(s.user_code)}.\n\n` +
      `If that was your agent, open this link to approve or deny it:\n${url}\n\n` +
      "The link expires in 24 hours. If you did not ask for this, ignore this email: nothing happens until someone presses Approve.",
  };
}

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
  if (mode === "on" && !(await turnstile.verify(c.env, field("cf-turnstile-response"), ipOf(c)))) {
    return startForm(c, s, { email, error: "The check that you are a person did not pass. Try again.", status: 403 });
  }
  await rateLimitCodes(c, email);
  let mailer: Mailer;
  try {
    mailer = getMailer(c.env);
  } catch (error) {
    track(c.env, "owner_code_email", { purpose: "link", result: "misconfigured" });
    throw error;
  }
  await takeMailBudget(c);
  const token = randomString(32);
  try {
    await mailer.send({ to: email, ...linkMail(c, s, token) });
  } catch (error) {
    track(c.env, "owner_code_email", { purpose: "link", result: "failed" });
    throw error;
  }
  track(c.env, "owner_code_email", { purpose: "link", result: "sent" });
  // One live link per email: a newer one replaces it, for whichever session.
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        "INSERT INTO owner_codes (email, purpose, code_hash, expires_at, attempts, session_id) VALUES (?, 'link', ?, ?, 0, ?) " +
          "ON CONFLICT(email, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, session_id = excluded.session_id",
      )
      .bind(email, await sha256Hex(token), isoIn(LINK_TTL_MS), s.id),
    c.env.DB.prepare("UPDATE start_sessions SET email = ? WHERE id = ?").bind(email, s.id),
  ]);
  funnel(c.env, "link_sent", s.client);
  return renderPage("Check your email", paragraph(`We sent a sign-in link to ${email}. Open it to approve or deny the agent. It expires in 24 hours.`));
});
