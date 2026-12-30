// src/api/owner-pages.ts — /signup and /recover: the browser pages for POST /v2/owners and /v2/owners/recover.
// They send the same 6-digit code, after the same Turnstile check the JSON routes need, and the human
// finishes with POST /v2/owners/verify. Agents start with POST /v2/start and the /go pages instead.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { ApiError } from "../lib/errors";
import { turnstileMode } from "../turnstile";
import { errorBox, esc, paragraph, renderPage } from "../web/pages";
import { formOf, pageRoute } from "./go";
import { normEmail, passesTurnstile, refuseWithoutTurnstile, sendRecoveryCode, sendSignupCode, type OwnerAction } from "./owners";

interface OwnerPage {
  action: OwnerAction;
  title: string;
  intro: string;
  button: string;
  send: (c: Context<AppEnv>, email: string) => Promise<void>;
  sent: (email: string) => string;
}

const SIGNUP: OwnerPage = {
  action: "owner-signup",
  title: "Sign up",
  intro: "We email you a 6-digit code. You then verify it with POST /v2/owners/verify to get your owner key and a first agent token.",
  button: "Email me a code",
  send: sendSignupCode,
  sent: (email) => `We sent a 6-digit code to ${email}. It expires in 15 minutes.`,
};

const RECOVER: OwnerPage = {
  action: "owner-recover",
  title: "Recover your owner key",
  intro: "If an account uses this email, we email it a 6-digit code. Verifying it issues a new owner key; the old one stops working. Agent tokens are unchanged.",
  button: "Email me a code",
  send: sendRecoveryCode,
  sent: (email) => `If an account uses ${email}, we sent it a 6-digit code. It expires in 15 minutes.`,
};

function form(c: Context<AppEnv>, p: OwnerPage, opts: { email?: string; error?: string; status?: number } = {}): Response {
  const on = turnstileMode(c.env) === "on";
  const body =
    paragraph(p.intro) +
    (opts.error ? errorBox(opts.error) : "") +
    `<form method="post">` +
    `<label for="email">Your email</label>` +
    `<input id="email" name="email" type="email" autocomplete="email" required maxlength="254" value="${esc(opts.email ?? "")}">` +
    (on ? `<div class="cf-turnstile" data-sitekey="${esc(c.env.TURNSTILE_SITE_KEY!)}" data-action="${p.action}"></div>` : "") +
    `<button type="submit">${esc(p.button)}</button></form>`;
  return renderPage(p.title, body, { status: opts.status, turnstile: on });
}

// Placeholders only: nothing typed is put into the command.
const verifyStep = (c: Context<AppEnv>) =>
  paragraph("Then finish with:") +
  `<p class="key">curl -X POST ${esc(new URL(c.req.url).origin)}/v2/owners/verify -H 'Content-Type: application/json' ` +
  `-d '{"email": "${esc("<your email>")}", "code": "${esc("<the code>")}"}'</p>`;

const show = (p: OwnerPage) =>
  pageRoute(async (c) => {
    refuseWithoutTurnstile(c);
    return form(c, p);
  });

const submit = (p: OwnerPage) =>
  pageRoute(async (c) => {
    refuseWithoutTurnstile(c);
    const field = await formOf(c);
    const typed = field("email");
    let email: string;
    try {
      email = normEmail(typed, c.env);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return form(c, p, { email: typed, error: `${error.message} ${error.nextStep}`, status: 400 });
    }
    // Before any rate limit or mail budget is spent, as on POST /v2/owners.
    if (!(await passesTurnstile(c, field("cf-turnstile-response"), p.action))) {
      return form(c, p, { email, error: "The check that you are a person did not pass. Try again.", status: 403 });
    }
    await p.send(c, email);
    return renderPage("Check your email", paragraph(p.sent(email)) + verifyStep(c));
  });

export const showSignup = show(SIGNUP);
export const submitSignup = submit(SIGNUP);
export const showRecover = show(RECOVER);
export const submitRecover = submit(RECOVER);
