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
