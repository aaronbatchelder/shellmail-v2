// Mail from the real site that asks to approve a device, a sign-in, an app's access or an account change is
// held for the owner: the agent never gets its codes or links. Ordinary signup mail is not held.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { holdReason, type HoldReason } from "../src/inbound/holds";
import { call, deliver, pass, signup } from "./helpers";

type Fixture = { name: string; subject: string; text: string; links?: string[] };

// Worded like the real thing, from the senders' public templates.
const HELD: [HoldReason, Fixture][] = [
  ["new_sign_in", { name: "GitHub: verify your device", subject: "[GitHub] Please verify your device", text: "Hey octocat!\n\nA sign in attempt requires further verification because we did not recognize your device. To complete the sign in, enter the verification code on the unrecognized device.\n\nDevice: Chrome on macOS\nVerification code: 482913\n\nIf you did not attempt to sign in to your account, your password may be compromised." }],
  ["new_sign_in", { name: "GitHub: new sign-in", subject: "[GitHub] A new SSH key was added / new sign-in", text: "We noticed a new sign-in to your GitHub account from a new device." }],
  ["new_sign_in", { name: "Google: critical security alert", subject: "Critical security alert", text: "New sign-in on Windows\n\nagent@example.com\n\nWe noticed a new sign-in to your Google Account on a Windows device. If this was you, you don't need to do anything. If not, we'll help you secure your account.\n\nCheck activity", links: ["https://accounts.google.com/AccountChooser?continue=https://myaccount.google.com/notifications"] }],
  ["new_sign_in", { name: "Google: was this you", subject: "Security alert", text: "Was this you? Someone just used your password to try to sign in to your account." }],
  ["new_sign_in", { name: "Google: verify it's you", subject: "Verify it's you", text: "Use this code to verify it's you: 482913" }],
  ["new_sign_in", { name: "Microsoft: unusual sign-in activity", subject: "Microsoft account unusual sign-in activity", text: "We detected something unusual about a recent sign-in to the Microsoft account ag*****@example.com.\n\nSign-in details\nCountry/region: Unknown\n\nPlease go to your recent activity page to let us know whether or not this was you.", links: ["https://account.live.com/Activity"] }],
  ["new_sign_in", { name: "Microsoft: approve sign in request", subject: "Approve sign in request", text: "Approve the sign in request by entering code 48 in the app." }],
  ["new_sign_in", { name: "Generic: login attempt", subject: "Login attempt blocked", text: "We blocked a login attempt from an unrecognized browser. Your code is 482913." }],
  ["new_sign_in", { name: "Generic: someone is trying to sign in", subject: "Your Acme code", text: "Someone is trying to sign in to your Acme account. If it was you, enter 482913." }],
  ["new_sign_in", { name: "Generic: confirm your login", subject: "Confirm your login", text: "Click the button below to confirm your login from Safari on iPhone.\nConfirm" }],
  ["new_sign_in", { name: "Generic: unusual activity", subject: "Unusual activity on your account", text: "We noticed unusual activity. Verify with code 482913." }],
  ["access_grant", { name: "OAuth: authorize application", subject: "[GitHub] A third-party OAuth application has been added to your account", text: "A third-party OAuth application (Acme CI) with read:org and repo scopes was recently authorized to access your account." }],
  ["access_grant", { name: "OAuth: wants to access", subject: "Acme Notes wants to access your Google Account", text: "Acme Notes wants access to your Google Account. Review and grant access only if you trust it.", links: ["https://accounts.google.com/o/oauth2/v2/auth?client_id=1"] }],
  ["access_grant", { name: "OAuth: approve authorization request", subject: "Authorization request", text: "Approve this authorization request to let Acme Bot read your workspace." }],
  ["access_grant", { name: "Device login code", subject: "Your device code", text: "To sign in on your TV, enter this code at acme.com/activate: WDJB-MJHT" }],
  ["access_grant", { name: "Consent link only", subject: "One more step", text: "Continue below.", links: ["https://acme.com/consent?request=abc"] }],
  ["access_grant", { name: "Device-login link only", subject: "Continue", text: "Open the link to continue.", links: ["https://microsoft.com/devicelogin"] }],
  ["account_change", { name: "Confirm your email change", subject: "Confirm your email change", text: "You asked to change the email on your Acme account to new@example.com. Confirm the change: https://acme.com/e/1" }],
  ["account_change", { name: "Email address changed", subject: "Your email address was changed", text: "The email address for your account was updated. If you didn't do this, contact us." }],
  ["account_change", { name: "Password reset", subject: "Reset your password", text: "Someone asked to reset the password for your account. Use the link below.", links: ["https://acme.com/reset-password?t=abc"] }],
  ["account_change", { name: "Password changed", subject: "Your password was changed", text: "Your Acme password was changed. If this wasn't you, recover your account now." }],
  ["account_change", { name: "Password reset code", subject: "Your Acme code", text: "Your password reset code is 482913." }],
  ["account_change", { name: "Reset link only", subject: "Action needed", text: "Click below.", links: ["https://acme.com/account/password_reset/abc"] }],
  ["account_change", { name: "2FA disabled", subject: "Security notice", text: "Two-factor authentication was turned off. To disable two-factor for good, confirm." }],
  ["account_change", { name: "Microsoft: account security code", subject: "Microsoft account security code", text: "Please use the following security code for the Microsoft account ag*****@example.com.\n\nSecurity code: 482913\n\nIf you don't recognize the Microsoft account ag*****@example.com, you can click here to remove your email address from that account." }],
  ["account_change", { name: "Amazon: password assistance", subject: "Amazon password assistance", text: "To authenticate, please use the following One Time Password (OTP):\n\n482913\n\nDon't share this OTP with anyone." }],
  ["account_change", { name: "Account recovery code", subject: "Your Acme code", text: "Account recovery code: 482913" }],
  ["account_change", { name: "Verify your identity", subject: "Your Acme code", text: "Enter 482913 to verify your identity and continue signing in." }],
  ["account_change", { name: "2FA disabled, reversed", subject: "Security notice", text: "Two-factor authentication has been disabled on your account." }],
  ["account_change", { name: "Confirm your new email address", subject: "Confirm your new email address", text: "Click below to confirm your new email address for Acme.", links: ["https://acme.com/e/confirm?t=1"] }],
  ["new_sign_in", { name: "Non-breaking hyphen in sign\u2011in", subject: "Notice", text: "We noticed a new sign\u2011in to your account." }],
  ["account_change", { name: "Reset code with a newsletter signup footer", subject: "Your Acme code", text: "Use 482913 to reset your password. Sign up for our newsletter!" }],
  ["new_sign_in", { name: "New sign-in from a device named Welcome", subject: "Your Acme code", text: 'We noticed a new sign-in from device "Welcome". If this was you, enter 482913.' }],
  ["new_sign_in", { name: "Sign-in attempt with a sign-up footer", subject: "Your Acme code", text: "Someone is trying to sign in to your Acme account from a new device. Code: 482913\n\nDon't have an account? Sign up" }],
  ["new_sign_in", { name: "Sign-in attempt under a welcome subject", subject: "Welcome to Acme", text: "Someone is trying to sign in to your account. Code: 482913" }],
  ["account_change", { name: "Password change code under a signup subject", subject: "Thanks for signing up", text: "Use 482913 to change your password." }],
];

// A sign-in link or login code: held unless it is the first mail the inbox ever got from the site.
const SIGN_IN: Fixture[] = [
  { name: "Slack: get signed in", subject: "Slack confirmation code: 482-913", text: "Your confirmation code is below — enter it in your open browser window and we'll help you get signed in.\n\n482-913" },
  { name: "One-time passcode to complete your sign-in", subject: "Your Acme passcode", text: "Use this one-time passcode to complete your sign-in: 482913" },
  { name: "Your sign-in link", subject: "Your sign-in link", text: "Here it is.", links: ["https://acme.com/m/1"] },
];

const RELEASED: Fixture[] = [
  { name: "GitHub: verify your email", subject: "[GitHub] Please verify your email address.", text: "Almost done, @octocat! To complete your GitHub sign up, we just need to verify your email address.\n\nVerify email address", links: ["https://github.com/users/octocat/emails/1/confirm_verification/abc"] },
  { name: "GitHub: launch code", subject: "Your GitHub launch code", text: "Here's your GitHub launch code, @octocat!\n\nContinue signing up for GitHub by entering the code below:\n\n84213567\n\nOpen GitHub" },
  { name: "Confirm your account", subject: "Confirm your account", text: "Thanks for signing up for Acme! Please confirm your account by clicking the link below.", links: ["https://acme.com/confirm?token=abc"] },
  { name: "Plain code", subject: "Your code is 123456", text: "Your verification code is 123456. It expires in 10 minutes. If you didn't request this, you can ignore this email." },
  { name: "Slack signup code", subject: "Slack confirmation code: 482-913", text: "Confirm your email address\n\nYour confirmation code is below — enter it in your open browser window and we'll help you get signed in.\n\n482-913\n\nIf you didn't request this email, there's nothing to worry about, you can safely ignore it." },
  { name: "Welcome", subject: "Welcome to Acme", text: "Welcome aboard! Your account is ready. You can update your email preferences any time." },
  { name: "Verify your email with never-share advice", subject: "Verify your email", text: "Enter 482913 to verify your email. Never share this code. Acme will never ask for your password." },
  { name: "Activate your account", subject: "Activate your Acme account", text: "Click to activate your account.", links: ["https://acme.com/activate?t=abc"] },
  { name: "Notion signup code", subject: "Your Notion signup code is 482913", text: "Use this temporary code to continue signing up:\n482913" },
  // A sign-in link or login code is held only once the inbox already handed something over (see below).
  { name: "Magic sign-in link (Notion)", subject: "Sign in to Notion", text: "Click the magic link below to sign in to Notion. This link expires in 1 hour.", links: ["https://www.notion.so/loginwithemail?token=abc"] },
  { name: "Magic sign-in link (Slack)", subject: "Your Slack sign-in link", text: "Here's your magic link to sign in to Acme Workspace on Slack.", links: ["https://acme.slack.com/z-app-1-abc"] },
  { name: "Code with a forgot-password footer", subject: "Your Acme code", text: "Your code is 482913. Forgot your password? Reset it any time." },
  { name: "Verify it's you while creating an account", subject: "Your Acme code", text: "Enter 482913 to verify it's you and finish creating your account." },
  { name: "New phone promotion", subject: "Welcome to Acme", text: "Get Acme on your new phone: download the app from your store." },
  { name: "OAuth credentials setup", subject: "Your Acme code", text: "Your verification code is 482913. Next, create OAuth credentials in the dashboard." },
  { name: "Signup with a change-password footer", subject: "Verify your email", text: "Thanks for signing up! Your code is 482913. You can change your password in settings at any time." },
];

describe("holdReason", () => {
  it.each(HELD)("holds as %s: %o", (reason, f) => {
    expect(holdReason({ subject: f.subject, text: f.text, links: f.links ?? [] })).toBe(reason);
  });

  it.each(RELEASED.map((f) => [f.name, f] as const))("does not hold: %s", (_, f) => {
    const r = holdReason({ subject: f.subject, text: f.text, links: f.links ?? [] });
    expect(r === null || r === "sign_in").toBe(true);
  });

  it.each(SIGN_IN.map((f) => [f.name, f] as const))("marks as sign_in: %s", (_, f) => {
    expect(holdReason({ subject: f.subject, text: f.text, links: f.links ?? [] })).toBe("sign_in");
  });

  it("marks a sign-in link or login code as sign_in, and signup mail as nothing", () => {
    expect(holdReason({ subject: "Sign in to Notion", text: "Click the magic link below to sign in.", links: [] })).toBe("sign_in");
    expect(holdReason({ subject: "Your login code", text: "Your login code is 482913.", links: [] })).toBe("sign_in");
    expect(holdReason({ subject: "Verify your email", text: "Your verification code is 482913.", links: [] })).toBeNull();
  });

  it("reads words wrapped across a line break", () => {
    expect(holdReason({ subject: "Notice", text: "We noticed a new\nsign-in to your account.", links: [] })).toBe("new_sign_in");
  });
});

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function setup() {
  const { agent_token, owner_key } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } })).json;
  return { token: agent_token, owner: owner_key, inbox };
}
const getCode = (token: string, inbox: { inbox_id: string }) => call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token });
const send = (to: string, subject: string, html: string) => deliver({ from: "no-reply@acme.com", to, subject, html, auth: pass("acme.com") });
const NEW_DEVICE = ["Please verify your device", "<p>We did not recognize your device. Verification code: 482913</p><a href=\"https://acme.com/verify-device?t=evil\">Verify</a>"] as const;

describe("held mail", () => {
  it("is never handed to the agent: wait_for_code reports it once, for the owner", async () => {
    const { token, inbox } = await setup();
    await send(inbox.address, ...NEW_DEVICE);
    const r = await getCode(token, inbox);
    expect([r.status, r.json.error]).toEqual([409, "held_for_owner"]);
    expect(r.json).toMatchObject({ email_id: expect.stringMatching(/^em_/), from_site: "acme.com", reason: "new_sign_in" });
    expect(r.json.next_step).toMatch(/human/i);
    expect(r.text).not.toMatch(/482913|t=evil/);
    const again = await getCode(token, inbox);
    expect(again.json.status).toBe("waiting");
    expect(again.text).not.toMatch(/482913|t=evil/);
  });

  it("is listed without codes or links", async () => {
    const { token, inbox } = await setup();
    await send(inbox.address, ...NEW_DEVICE);
    for (const query of ["", "?wait=1", "?trusted_only=true"]) {
      const r = await call("GET", `/v2/inboxes/${inbox.inbox_id}/emails${query}`, { token });
      expect(r.json.emails[0], query).toMatchObject({ codes: [], links: [], code_withheld: "held_for_owner", held: "new_sign_in" });
      expect(r.text).not.toMatch(/482913|t=evil/);
    }
  });

  it("does not stop a later ordinary code from arriving", async () => {
    const { token, inbox } = await setup();
    await send(inbox.address, ...NEW_DEVICE);
    expect((await getCode(token, inbox)).json.error).toBe("held_for_owner");
    await send(inbox.address, "Verify your email", "<p>Your verification code is 777777</p>");
    expect((await getCode(token, inbox)).json).toMatchObject({ status: "found", code: "777777" });
  });

  it("is shown to the owner, who can download it", async () => {
    const { owner, inbox } = await setup();
    await send(inbox.address, ...NEW_DEVICE);
    await send(inbox.address, "Verify your email", "<p>Your verification code is 777777</p>");
    const listed = (await call("GET", "/v2/owner/inboxes", { token: owner })).json.inboxes[0];
    expect(listed.held_count).toBe(1);
    expect(listed.held).toEqual([{ email_id: expect.stringMatching(/^em_/), received_at: expect.any(String), sender_site: "acme.com", reason: "new_sign_in" }]);
    const raw = await call("GET", `/v2/emails/${listed.held[0].email_id}/raw`, { token: owner });
    expect(raw.status).toBe(200);
    expect(raw.res.headers.get("ShellMail-Held")).toBe("new_sign_in");
  });

  it("is not shown to the owner as held when it came from an unverified sender (rows stored before the sender rule)", async () => {
    const { owner, inbox } = await setup();
    await send(inbox.address, ...NEW_DEVICE);
    await env.DB.prepare("UPDATE messages SET sender_verified = 0").run();
    const listed = (await call("GET", "/v2/owner/inboxes", { token: owner })).json.inboxes[0];
    expect([listed.held_count, listed.held]).toEqual([0, []]);
    const id = (await env.DB.prepare("SELECT id FROM messages").first<{ id: string }>())!.id;
    const raw = await call("GET", `/v2/emails/${id}/raw`, { token: owner });
    expect(raw.status).toBe(200);
    expect(raw.res.headers.get("ShellMail-Held")).toBeNull();
  });

  it("is stored with its reason", async () => {
    const { inbox } = await setup();
    await send(inbox.address, "Reset your password", "<a href=\"https://acme.com/reset-password?t=1\">Reset</a>");
    const row = await env.DB.prepare("SELECT held_reason FROM messages").first<{ held_reason: string | null }>();
    expect(row!.held_reason).toBe("account_change");
  });

  it("holds an OAuth consent link even when the words say little", async () => {
    const { token, inbox } = await setup();
    await send(inbox.address, "One more step", "<a href=\"https://acme.com/oauth/authorize?client_id=evil\">Continue</a>");
    expect((await getCode(token, inbox)).json).toMatchObject({ error: "held_for_owner", reason: "access_grant" });
  });

  // A fresh address can have no account yet, so its first sign-in link is the agent's own signup. Once the inbox
  // handed a code over, an account exists, and a sign-in link may be someone else signing in to it.
  it("releases a sign-in link to a fresh inbox, and holds one after a code was handed over", async () => {
    const { token, inbox } = await setup();
    await send(inbox.address, "Sign in to Acme", "<p>Click the magic link below to sign in.</p><a href=\"https://acme.com/magic?t=1\">Sign in</a>");
    expect((await getCode(token, inbox)).json).toMatchObject({ status: "found", link: "https://acme.com/magic?t=1" });
    await send(inbox.address, "Sign in to Acme", "<p>Click the magic link below to sign in.</p><a href=\"https://acme.com/magic?t=2\">Sign in</a>");
    const r = await getCode(token, inbox);
    expect(r.json).toMatchObject({ error: "held_for_owner", reason: "sign_in" });
    expect(r.text).not.toContain("t=2");
  });

  const magic = (to: string, n: number) =>
    send(to, "Sign in to Acme", `<p>Click the magic link below to sign in.</p><a href="https://acme.com/magic?t=${n}">Sign in</a>`);

  it("holds a sign-in link when the site already sent anything, even if nothing was handed over", async () => {
    const { token, inbox } = await setup();
    // The site's first email was held, so nothing was ever delivered.
    await send(inbox.address, ...NEW_DEVICE);
    await magic(inbox.address, 1);
    const held = (await env.DB.prepare("SELECT held_reason FROM messages ORDER BY rowid").all<{ held_reason: string | null }>()).results;
    expect(held.map((r) => r.held_reason)).toEqual(["new_sign_in", "sign_in"]);
    expect((await getCode(token, inbox)).text).not.toContain("t=1");
  });

  it("holds the second of two sign-in links that arrive before any wait", async () => {
    const { inbox } = await setup();
    await magic(inbox.address, 1);
    await magic(inbox.address, 2);
    const held = (await env.DB.prepare("SELECT held_reason FROM messages ORDER BY rowid").all<{ held_reason: string | null }>()).results;
    expect(held.map((r) => r.held_reason)).toEqual([null, "sign_in"]);
  });

  it("holds a sign-in link after the site's earlier mail arrived unrequested", async () => {
    const { inbox } = await setup();
    await env.DB.prepare("UPDATE inboxes SET created_at = ? WHERE id = ?").bind(ago(60 * 60_000), inbox.inbox_id).run();
    await send(inbox.address, "Welcome", "<p>Welcome aboard.</p>");
    await magic(inbox.address, 1);
    const row = await env.DB.prepare("SELECT held_reason FROM messages ORDER BY rowid DESC").first<{ held_reason: string | null }>();
    expect(row!.held_reason).toBe("sign_in");
  });

  it("does not count unverified mail claiming to be the site as earlier mail", async () => {
    const { inbox } = await setup();
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Hi", text: "Hello" });
    await magic(inbox.address, 1);
    const row = await env.DB.prepare("SELECT held_reason FROM messages ORDER BY rowid DESC").first<{ held_reason: string | null }>();
    expect(row!.held_reason).toBeNull();
  });

  it("reports held mail before other warnings, and does not count unrequested held mail as deliverable", async () => {
    const { token, inbox } = await setup();
    await env.DB.prepare("UPDATE inboxes SET created_at = ? WHERE id = ?").bind(ago(60 * 60_000), inbox.inbox_id).run();
    await send(inbox.address, ...NEW_DEVICE);
    await send(inbox.address, "Verify your email", "<p>Your verification code is 777777</p>");
    expect((await getCode(token, inbox)).json.error).toBe("held_for_owner");
    expect((await getCode(token, inbox)).json.error).toBe("arrived_unrequested");
  });
});
