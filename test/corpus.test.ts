// test/corpus.test.ts
import { expect, it } from "vitest";
import { extractCodes } from "../src/inbound/extract";
import { cleanHtml } from "../src/inbound/hidden-text";

// Synthetic corpus: 20 sender styles x 5 code formats x 2 layouts = 200 cases.
// Real-world samples captured in staging (Task 16) are added to this file in phase 4.
const SENDERS = [
  "Acme Cloud", "GitHub", "Stripe", "Notion", "Linear", "Vercel", "Slack", "Figma", "Shopify", "Atlassian",
  "Dropbox", "Zoom", "Twilio", "Discord", "Airtable", "Canva", "HubSpot", "Webflow", "Supabase", "Netlify",
];
const alnum = (n: number) => `${"KXQZRT"[n % 6]}${n % 10}X${(n * 7) % 10}Q${(n * 3) % 10}`;
const FORMATS: { shown: (n: number) => string; expected: (n: number) => string }[] = [
  { shown: (n) => String(100000 + n * 4271).slice(0, 6), expected: (n) => String(100000 + n * 4271).slice(0, 6) },
  { shown: (n) => { const v = String(200000 + n * 3917).slice(0, 6); return `${v.slice(0, 3)}-${v.slice(3)}`; }, expected: (n) => String(200000 + n * 3917).slice(0, 6) },
  { shown: (n) => { const v = String(300000 + n * 2311).slice(0, 6); return `${v.slice(0, 3)} ${v.slice(3)}`; }, expected: (n) => String(300000 + n * 2311).slice(0, 6) },
  { shown: (n) => String(1000 + n * 37).slice(0, 4), expected: (n) => String(1000 + n * 37).slice(0, 4) },
  { shown: (n) => alnum(n), expected: (n) => alnum(n) },
];
const SUBJECTS = ["Verify your email", "Your sign-in code", "Confirm your account", "Your one-time passcode", "Security code"];
const FOOTER = "Questions? Reply to this email. 500 Market St, Suite 94107, San Francisco, CA 94107. Call 415-555-0199. © 2026. Order history: #88231.";

function plain(sender: string, code: string, i: number): { subject: string; html: string } {
  const intro = i % 2 ? `Hi there,\n\nWelcome to ${sender}!` : `Hello,`;
  return {
    subject: SUBJECTS[i % SUBJECTS.length],
    html: `<pre>${intro}\n\nYour ${sender} verification code is ${code}\n\nIt expires in 10 minutes.\n\n${FOOTER}</pre>`,
  };
}

function styled(sender: string, code: string, i: number): { subject: string; html: string } {
  return {
    subject: `${SUBJECTS[(i + 2) % SUBJECTS.length]} for ${sender}`,
    html: `<table><tr><td><img src="https://cdn.example/logo.png" alt="${sender}"></td></tr>` +
      `<tr><td><h1>Confirm it's you</h1><p>Enter this code to finish signing in:</p>` +
      `<div style="font-size:32px;letter-spacing:6px;background:#f4f4f4;padding:12px">${code}</div>` +
      `<a href="https://example.com/verify" style="color:#fff;background:#05f">Or click to verify</a></td></tr>` +
      `<tr><td style="color:#888;font-size:12px">${FOOTER}</td></tr></table>`,
  };
}

it("extracts the right code from at least 99% of the corpus", async () => {
  const misses: string[] = [];
  let total = 0;
  for (const [si, sender] of SENDERS.entries()) {
    for (const [fi, f] of FORMATS.entries()) {
      for (const layout of [plain, styled]) {
        const n = si * 13 + fi * 7 + 3;
        const email = layout(sender, f.shown(n), n);
        const text = (await cleanHtml(email.html)).text;
        const got = extractCodes(email.subject, text)[0];
        total++;
        if (got !== f.expected(n)) misses.push(`${sender}/${fi}/${layout.name}: expected ${f.expected(n)}, got ${got}`);
      }
    }
  }
  expect(total).toBe(200);
  expect(misses.length, misses.join("\n")).toBeLessThanOrEqual(2);
});

// Transactional mail that carries no code. Returning anything for one of these is a wrong code.
const STREET = "Acme Inc, 1455 Market Street, Suite 600, San Francisco, CA 94103";
const NEGATIVES: [string, string][] = [
  // magic links and verification links
  ["Sign in to Linear", "Click the button below to sign in. This link expires in 15 minutes and can only be used once.\nLinear Orbit, Inc. 2261 Market Street #4855, San Francisco, CA 94114"],
  ["Your login link", "Use this link to log in: https://acme.com/auth?token=482913\nIf you did not request it, ignore this email. " + STREET],
  ["Confirm your email", "Confirm your email address to finish signing up. Verify at acme.com/confirm/48291337\n" + STREET],
  ["Verify your email", "Please verify your email to activate your account.\n548 Market St, PMB 62411, San Francisco, California 94104"],
  ["Your secure sign-in link", "Tap to sign in securely. Requested from San Francisco 94107 at 10:45 on 12/25/2026."],
  ["Verify your device", "We did not recognize this device. Approve the sign in from the link. Device ID: 7741823"],
  ["Confirm your account", "Hi, verify your account by clicking the link. Account: 48291337"],
  ["Activate your workspace", "Workspace acme-2026 is waiting. Log in to confirm. 500 Howard Street, San Francisco, CA 94105"],
  ["Sign in to your security dashboard", "Security review is due. Sign in to confirm your settings. Policy 88231."],
  // receipts and orders
  ["Your receipt from Acme #2041-7782", "Receipt #2041-7782\nAmount paid $20.00\nDate paid December 24, 2026\nPayment method Visa - 4242\nConfirm your billing details in the dashboard."],
  ["Your order has shipped", "Order #112-4829137-5512331 will arrive Dec 28. Sign in to track it.\n410 Terry Avenue N., Seattle, WA 98109"],
  ["Order confirmation", "Thanks! Your order number is 556677. Total $1,299.00. Ship to 1600 Amphitheatre Parkway, Mountain View, CA 94043"],
  ["Order 884213 confirmed", "We received order 884213. Please confirm the delivery address: 77 King Street, London EC2A 4BX"],
  ["Invoice INV-20931 is available", "Invoice number: INV-20931. Amount due 4,500.00 USD. Log in to pay."],
  ["Your Uber receipt", "Total $23.48. Trip on 12/24/2026, 18:05. Verify charges in the app. Trip ID: 99812734"],
  ["Payment received", "We received your payment of $49.00. Transaction ID 7381920. Keep this for your records and security."],
  ["Your subscription renewed", "Plan Pro 2026. Next charge 01/25/2027. Customer number 448812. Sign in to manage."],
  ["Refund processed", "A refund of €35,00 was issued to your card ending in 4242. Reference 55667788."],
  ["Your parcel is on its way", "Tracking number 9400 1112 0620 3947 5512 00. Confirm a delivery window online."],
  ["Delivery update", "UPS 1Z999AA10123456784 is out for delivery to 12 Oak Road, Springfield 62701."],
  // security alerts
  ["Security alert", "A new sign-in to your account from Chrome on Windows.\nIf this was you, you don't need to do anything. Device ID 7741823."],
  ["Security alert", "New sign-in from San Francisco 94107, United States."],
  ["Security alert", "We noticed a login from Chrome 120 on macOS 14. Error 4031."],
  ["New login to your account", "Location: Austin, TX 78701\nIP: 203.0.113.7\nTime: 2026-12-25 09:14\nIf this wasn't you, secure your account."],
  ["Unusual sign-in activity", "Someone tried to log in from Berlin, 10115, Germany. Please verify it was you."],
  ["Was this you?", "Sign-in blocked for account 48291337. Case #99120. Review your security settings."],
  ["A new SSH key was added", "Key fingerprint SHA256:9f8a2b1c was added on 25 Dec 2026. Verify it at github.com/settings/keys/99812"],
  ["Failed login attempts", "There were 5000 failed attempts in 24 hours. Confirm your security settings."],
  // password notices
  ["Your password was changed", "The password for your account was changed on 12/25/2026 at 10:45. If this wasn't you, call 1-800-555-0199."],
  ["Reset your password", "We received a request to reset the password for your account (ID 48291337). The link expires in 60 minutes.\n100 Main St, Springfield, IL 62701"],
  ["Password reset confirmation", "Your password has been reset. Ticket 9981. Contact support at +1 (415) 555-0199 to verify."],
  ["Two-factor authentication enabled", "Two-factor authentication is now on for your account. You enrolled a phone ending 4242 on 12/25/2026."],
  ["Your PIN was changed", "The PIN for your card ending 9921 was changed. If not you, call 0800 123 4567."],
  ["Recovery codes viewed", "Your backup codes were viewed from Portland 97201. Sign in to review."],
  // card payments
  ["Confirm your payment", "Confirm the payment of 49.99 on card ending 4242."],
  ["Card payment confirmation", "You paid £12.50 at TESCO STORES 3297 with card **** 8812. Verify in the app."],
  ["Transaction alert", "A charge of $980 was made on your card, last 4 digits 1234. Ref: 77120933"],
  ["Your statement is ready", "Statement for account ending in 5521 is ready. Sign in securely to view. P.O. Box 15298, Wilmington, DE 19850"],
  ["Payment declined", "Your Mastercard 4444 was declined. Error code 51002. Update your card to confirm your subscription."],
  ["Wire transfer sent", "Confirmation number 44810293. Amount $5,000. Log in to verify."],
  // bookings and appointments
  ["Booking confirmed", "Booking confirmation ABC123 for your flight on Dec 28."],
  ["Your reservation", "Booking reference: QX7R2K. Check in 15:00, 4 nights. 250 Ocean Drive, Miami Beach, FL 33139"],
  ["Flight itinerary", "Flight UA 1482 departs 06:40. Confirmation number K7XQ92. Verify your passport details."],
  ["Appointment confirmed", "See you on 12/29/2026 at 14:30, Room 4012, 30 Harbour Square, Toronto. Call 416-555-0100 to confirm."],
  ["Table confirmed", "Dinner for 4 at 19:30. Reservation ID: 66120. Please confirm if plans change."],
  ["Event registration", "You're registered for DevCon 2026. Ticket #A88231. Sign in at the desk."],
  // newsletters and product mail
  ["This week at Acme", "10000 teams joined in 2026. Read how security teams save 1500 hours. Unsubscribe: acme.com/u/99213"],
  ["Your AI assistant is ready", "Meet the new assistant, built on GPT4 and trained for 2000 workflows. Log in to try it."],
  ["Holiday sale", "Use promo code SAVE2026 at checkout. Ends 12/31/2026."],
  ["20% off this week", "Your discount code XMAS25 is waiting. Sign in to shop."],
  ["Monthly usage report", "You used 48291 requests and 1337 builds this month. Confirm your plan limits."],
  ["Welcome to Acme", "Thanks for signing up! Confirm your email to get started. Your account number is 4829137."],
  ["Getting started", "To sign in, follow steps 1 2 3 4 in the app. Verify your profile when done."],
  ["Your weekly security digest", "CVE-2026-48291 affects 3 projects. Sign in to verify the fix in build 7731."],
  // "<word> code" phrases that are not sign-in codes
  ["API incident summary", "Requests returned status code 50312 for part of the morning."],
  ["Payroll update", "HMRC sent us a new tax code 1257L for you. It applies from your next payslip."],
  ["New payee added", "Sort code 20-45-53, account 41829137 was added to your payees."],
  ["Travel plans", "Your departure airport code and gate are printed on page 2. Fare basis 77812."],
  ["Invite friends", "Share your referral code FRIEND2026 and you both get a month free."],
  ["Review requested", "Priya asked for your code review on build 48291."],
  ["Code review reminder", "Code review for release 77120 is still open."],
  ["Response report", "Status code 20415 was logged by the gateway."],
  // numbers that sit near, but not after, a real keyword
  ["Security notice", "Your verification settings changed. Nobody will ask for a passcode by email. Our records list reference point 66120."],
  ["Card PIN mailed", "Your PIN is on its way by post and should reach you by the 29th, along with leaflet 88231."],
  ["Lost badge", "Never tell anyone your passcode.\nThe facilities desk opens daily.\nLockers are on level 3.\n55012"],
  // labelled values
  ["Incident opened", "Incident 48291 was opened. Do not post your access code in the channel."],
  ["Support update", "About the code: ticket 77812 is with engineering."],
  ["Case closed", "Your code question, case 50391, is now closed."],
  ["HR record", "Keep your code handy. Employee number 004182 is now active."],
  ["Merged", "This code change in pull request 48211 was merged."],
  ["Build notice", "The code in PR 90412 passed checks."],
  ["Issue assigned", "You own the code for issue 33107 now."],
  ["Gate change", "Have your code ready: flight BA 2490 leaves from gate B1432."],
  ["Seat assigned", "Show your code at boarding, seat 1432A."],
  ["Meeting moved", "The code walkthrough is now in room 4012."],
  ["Account notice", "About your code of conduct form for account 41829137."],
];

it("returns a code for at most one of the code-less emails", async () => {
  const wrong: string[] = [];
  for (const [subject, body] of NEGATIVES) {
    const got = extractCodes(subject, (await cleanHtml(`<pre>${body}</pre>`)).text);
    if (got.length) wrong.push(`${subject}: ${got.join(",")}`);
  }
  expect(NEGATIVES.length).toBeGreaterThanOrEqual(50);
  expect(wrong.length, wrong.join("\n")).toBeLessThanOrEqual(1);
});
