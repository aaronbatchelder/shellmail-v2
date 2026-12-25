import { baseDomain } from "../lib/domains";

const CODE_KEYWORDS = /(code|verification|verify|otp|passcode|pin\b|one[- ]time|security|confirm|log ?in|sign[- ]?in|2fa|token)/i;
const CODE_RE = /(?<![\w-])(\d{3}[- ]\d{3}|[A-Z0-9]{4,8})(?![\w-])/g;
// Codes drawn one digit per <span> or <td> arrive as "4 8 2 9 1 3" or one digit per line.
const SPACED_RE = /(?<![\w-])\d(?:(?: |\r?\n)\d)+(?![\w-])/g;
const STATED = /\b(code|otp|passcode|pin)\b[ \t]*(is\b|:)\s*$/i;
const YEAR = /^(19|20)\d{2}$/;

// Numbers that are something other than a code. Each is blanked before looking for candidates.
// Patterns run over untrusted mail, so keep their repetition bounded or anchored.
const DECOYS: RegExp[] = [
  /https?:\/\/\S+/g,
  /(?<![\w.+-])[\w.+-]+@[\w.-]+/g, // email addresses
  /(?<!\d)\d{1,4}([/.-])\d{1,2}\1\d{1,4}(?!\d)/g, // dates
  /(?<!\d)\d{1,2}(:\d{2}){1,2}(?!\d)/g, // times
  /(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|(?<!\d)\d{3}[ .-])\d{3}[ .-]?\d{4}(?!\d)/g, // phone numbers
  /\b(call|phone|tel|fax)\b[^\d\n]{0,12}\d[\d .()-]{4,20}\d/gi,
  /(?<!\d)\d{3,}(?:[ -]\d{3,}){2,}(?!\d)/g, // long grouped numbers: tracking, cards
  /[$€£¥₹][ \t]?\d[\d,.]*/g, // prices
  /(?<![\d,.])\d[\d,.]*[ \t]?(USD|EUR|GBP|CAD|AUD|dollars|points|seconds|minutes|hours|days)\b/gi,
  /(?<![\d,.])\d+(?:[.,]\d+)+/g, // decimals and thousands
  // US state and ZIP
  /\b(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY]) \d{5}(-\d{4})?(?!\d)/g,
  /\b(zip|postal)([ \t]?code)?[ \t]*:?[ \t]*\d{4,6}/gi,
  // "Order 88231", "Suite 1200"
  /\b(order|invoice|receipt|ticket|suite|ste|apt|unit|floor|box|parcel)[ \t]+[A-Z-]{0,4}\d[A-Z0-9-]{0,30}/gi,
  // "Invoice number: 5566", "ref# 99812", "Tracking no. 9400"
  /\b(order|invoice|receipt|ticket|case|reference|ref|account|acct|booking|confirmation|transaction|shipment|tracking|customer|member|policy)[ \t]*(number\b|no\.|id\b|#)[ \t]*(is\b)?[ \t]*[:#]?[ \t]*[A-Z-]{0,4}\d[A-Z0-9-]{0,30}/gi,
  /(?<!\bcode[ \t]{0,3}:?[ \t]{0,3})#[ \t]?\d[\d-]{0,30}/gi,
];

// Same length as the input, so candidate positions still index into the original text.
const maskDecoys = (text: string) => DECOYS.reduce((t, re) => t.replace(re, (m) => "~".repeat(m.length)), text);

export function extractCodes(subject: string, body: string): string[] {
  const found: { value: string; score: number; order: number }[] = [];
  let order = 0;
  const scan = (text: string, bonus: number) => {
    const masked = maskDecoys(text);
    const candidates = [...masked.matchAll(SPACED_RE), ...masked.matchAll(CODE_RE)].sort((a, b) => a.index - b.index);
    for (const m of candidates) {
      const raw = m[0];
      const value = raw.replace(/[-\s]/g, "");
      if (value.length < 4 || value.length > 8 || !/\d/.test(value)) continue;
      const at = m.index;
      const stated = STATED.test(text.slice(Math.max(0, at - 30), at));
      if (YEAR.test(value) && !stated) continue;
      const window = text.slice(Math.max(0, at - 80), at + raw.length + 40);
      if (!CODE_KEYWORDS.test(window)) continue;
      const score =
        bonus +
        (stated ? 4 : 0) +
        (/^\d{6}$/.test(value) ? 3 : 0) +
        (/^\d+$/.test(value) ? 1 : 0) +
        (/[A-Z]/.test(value) && /^[A-Z0-9]{6}$/.test(value) ? 2 : 0); // mixed 6-char codes beat stray numbers
      found.push({ value, score, order: order++ });
    }
  };
  scan(subject, 5);
  scan(body, 0);
  found.sort((a, b) => b.score - a.score || a.order - b.order);
  return [...new Set(found.map((f) => f.value))];
}

export interface LinkResult {
  kept: { url: string; host: string; rank: number }[];
  ignored: { url: string; host: string | null; reason: string }[];
}

const VERIFY_HINT = /verify|confirm|activate|magic|token|login|signin|sign-in|auth|reset/i;
const BOILERPLATE = /unsubscribe|privacy|terms|preferences|legal|cookie/i;
// The URL parser rewrites every IPv4 spelling to dotted decimal and brackets IPv6.
const IP_HOST = /^(\[.*\]|\d{1,3}(\.\d{1,3}){3})$/;

function refusal(u: URL, host: string, site: string | null): string | null {
  if (u.username || u.password) return "userinfo";
  if (IP_HOST.test(host)) return "ip_host";
  if (u.port) return "nonstandard_port"; // empty for the protocol's default port
  if (!site) return "no_sender_domain";
  // Redirect wrappers (click tracking) are not followed or decoded: they count as their own domain.
  if (baseDomain(host) !== baseDomain(site)) return "other_domain";
  if (BOILERPLATE.test(u.href)) return "boilerplate";
  return null;
}

// `site` is the inbox's declared domain if it has one, otherwise the sender's domain.
export function extractLinks(hrefs: string[], text: string, site: string | null): LinkResult {
  const bare = [...text.matchAll(/https?:\/\/[^\s<>"')\]]+/g)].map((m) => m[0].replace(/(?<![.,;:!?])[.,;:!?]+$/, ""));
  const out: LinkResult = { kept: [], ignored: [] };
  const seen = new Set<string>();
  for (const raw of [...hrefs, ...bare]) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") continue;
    // Return the parsed form, so whoever opens it sees the same host that was checked.
    const url = u.href;
    if (seen.has(url)) continue;
    seen.add(url);
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    const reason = refusal(u, host, site);
    if (reason) out.ignored.push({ url, host, reason });
    else out.kept.push({ url, host, rank: VERIFY_HINT.test(url) ? 10 : 0 });
  }
  out.kept.sort((a, b) => b.rank - a.rank);
  return out;
}
