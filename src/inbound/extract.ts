import { baseDomain, isValidHost } from "../lib/domains";

// Only words that name a code can qualify a number. "Confirm", "security" or "sign in" appear on mail
// with no code at all, and a wrong code is worse than none. Bare "code" needs a word before it from this
// list, so that "status code", "tax code" or whatever comes next doesn't count unless we allow it.
const SPECIFIC = /\b(?:passcodes?|otp|pin|one[- ]time[ \t]password|verification[ \t-]code)\b/gi;
const CODE_WORD = /\bcodes?\b(?![ \t-](?:review|of conduct))/gi;
const BEFORE_CODE =
  /(?:\b(?:verification|security|log-?in|sign-?in|one-?time|access|confirmation|auth|authentication|two-factor|2fa|mfa|otp|your|the|this|a|enter|use)|[a-z]['’]s)[ \t\r\n]{1,3}$/i;
// "Steam Guard code", "Microsoft code". A capital that only starts the sentence says nothing.
const BRAND_BEFORE = /[A-Z][A-Za-z0-9]{1,20}[ \t]{1,3}$/;
const SENTENCE_START = /(?:^|[.!?:\n])[ \t\r]{0,3}$/;
const REACH = 25; // how far along its line a keyword reaches; further down, a code needs a line to itself
// "Use 123-456 to sign in": the number is what the reader is told to use.
const USE_BEFORE = /\b(use|enter|type|input)[ \t]{1,3}$/i;
const USE_AFTER = /^[ \t]{1,3}to[ \t]{1,3}(sign|log|verify|confirm|continue)\b/i;
// "code is X" and "code: X", or the other way round: "X is your Acme code".
const STATED = /\b(code|otp|passcode|pin)\b[ \t]{0,3}(is\b|:)\s{0,4}$/i;
const STATED_AFTER = /^[ \t]{1,3}is[ \t]{1,3}(?:your|the)\b[^.\n]{0,40}?\b(?:code|otp|passcode|pin)\b/i;

// Where each keyword in `text` ends.
function keywordEnds(text: string): number[] {
  const ends = [...text.matchAll(SPECIFIC)].map((m) => m.index + m[0].length);
  for (const m of text.matchAll(CODE_WORD)) {
    const before = text.slice(Math.max(0, m.index - 30), m.index);
    const brand = BRAND_BEFORE.exec(before);
    const counts =
      SENTENCE_START.test(before) ||
      BEFORE_CODE.test(before) ||
      (brand !== null && !SENTENCE_START.test(before.slice(0, brand.index)));
    if (counts) ends.push(m.index + m[0].length);
  }
  return ends;
}

// `gap` runs from a keyword to a candidate on its own line: allow the next two non-blank lines.
const isNearbyLine = (gap: string) => gap.includes("\n") && gap.split("\n").slice(1).filter((line) => line.trim()).length <= 1;
const YEAR = /^(19|20)\d{2}$/;
const MAX_CODES = 3;
const SCORE_MARGIN = 1;

// One pass, longest shapes first, so a group is never also read as its parts.
const CANDIDATE_RE = new RegExp(
  [
    // One digit per <span> or <td>: "4 8 2 9 1 3" or one per line.
    String.raw`(?<![\w-])\d(?:(?: |\r?\n)\d){1,20}(?![\w-])`,
    // Grouped digits: 482 913, 4829-1337, 48 29 13.
    String.raw`(?<![\w-]|\d )(?:\d{4}[- ]\d{4}|\d{3}[- ]\d{3}|\d{2}[- ]\d{2}[- ]\d{2})(?![\w-]| \d)`,
    // Google and Facebook prefixes. The user types only the digits, so only those are captured.
    String.raw`(?<![\w-])(?:G|FB)-(?<digits>\d{4,8})(?![\w-])`,
    // Dashed letters and digits (KXQ-7R2) stay as shown: sites differ on whether the dash is typed.
    String.raw`(?<![\w-])(?<dashed>(?=[A-Z-]{0,8}\d)(?=[\d-]{0,8}[A-Z])[A-Z0-9]{3,4}-[A-Z0-9]{3,4})(?![\w-])`,
    String.raw`(?<![\w-])[A-Za-z0-9]{4,8}(?![\w-])`,
  ].join("|"),
  "g",
);

// Things that are not codes, including "... code" phrases that must not count as evidence. Each is blanked
// before looking for keywords or candidates. They run over untrusted mail: never put two repetitions that
// can match the same character next to each other, and bound or anchor the rest.
const VALUE = String.raw`(?=[A-Za-z-]{0,20}\d)[A-Za-z0-9-]{1,30}`; // a token with a digit in it
const labelled = (label: string, separator = "[ \\t:#]") =>
  new RegExp(String.raw`\b(?:${label})${separator}{0,6}(?:is[ \t:]{1,3})?${VALUE}`, "gi");

const DECOYS: RegExp[] = [
  /https?:\/\/\S+/g,
  /(?<![\w.-])(?:[\w-]{1,63}\.){1,5}[a-z]{2,10}\/\S{0,300}/gi, // links written without a scheme
  /(?<![\w.+-])[\w.+-]{1,64}@[\w.-]{1,255}/g, // email addresses
  /(?<!\d)\d{1,4}([/.-])\d{1,2}\1\d{1,4}(?!\d)/g, // dates
  /(?<!\d)\d{1,2}(:\d{2}){1,2}(?!\d)/g, // times
  /(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|(?<!\d)\d{3}[ .-])\d{3}[ .-]?\d{4}(?!\d)/g, // phone numbers
  /\b(call|phone|tel|fax)\b[^\d\n]{0,12}\d[\d .()-]{4,20}\d/gi,
  /(?<!\d)\d{3,30}(?:[ -]\d{3,30}){2,20}(?!\d)/g, // long grouped numbers: tracking, cards
  /[$€£¥₹][ \t]?\d[\d,.]{0,20}/g, // prices
  /(?<![\d,.])\d[\d,.]{0,20}[ \t]?(USD|EUR|GBP|CAD|AUD|dollars|points|seconds|minutes|hours|days)\b/gi,
  /(?<![\d,.])\d+(?:[.,]\d+)+/g, // decimals and thousands
  // Card endings
  /\b(?:ending(?:[ \t]{1,3}(?:in|with))?|ends[ \t]{1,3}in|last[ \t]{1,3}(?:4|four)(?:[ \t]{1,3}digits)?)[ \t:#*•]{0,8}\d{4}/gi,
  /\b(?:visa|mastercard|amex|card)[ \t:#*•·x-]{1,12}\d{4}/gi,
  /[*•]{2,12}[ \t]{0,3}\d{2,6}/g,
  // Postcodes: US state and ZIP, a ZIP after a place name or ending a line, UK
  /\b(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY]) \d{5}(-\d{4})?(?!\d)/g,
  /(?<=\b(?!(?:Code|Passcode|OTP|PIN|Is|Enter|Use)\b)[A-Z][a-z]{2,20},?[ \t])\d{5}(?:-\d{4})?(?=[ \t]{0,3}(?:[,.]|\r?$))/gm,
  /(?<=,[ \t]{0,3})\d{5}(?:-\d{4})?(?=[ \t]{0,3}(?:[,.]|\r?$))/gm,
  /\b[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2}\b/g,
  // Street numbers: "1455 Market Street", "500 Howard St"
  /(?<![\w-])\d{1,6}(?=[ \t]{1,3}(?:[A-Z0-9][\w.'-]{0,20}[ \t]{1,3}){0,4}(?:St|Street|Ave|Avenue|Road|Rd|Blvd|Boulevard|Suite|Way|Lane|Ln|Drive|Dr|Parkway|Pkwy|Place|Court|Square|Terrace|Highway)\b)/g,
  // Labelled values
  labelled("account|acct|incident|ticket|case|issue|flight(?:[ \\t]{1,3}[A-Z]{2})?|seat|gate|room|pull[ \\t]{1,3}request", "[ \\t#:]"),
  labelled("employee[ \\t]{1,3}(?:number|no\\.|id)|sort[ \\t-]{0,3}code"),
  /\bPR[ \t#]{0,3}\d{1,10}/g,
  // No colon here: "verify your order: 482913" introduces a code.
  labelled("order|invoice|receipt|ticket|suite|ste|apt|unit|floor|box|parcel", "[ \\t#]"),
  labelled("acct|ref|reference|error(?:[ \\t]{1,3}code)?"),
  labelled("(?:promo|discount|coupon|zip|postal|area)(?:[ \\t-]{0,3}codes?)?"),
  labelled("booking(?:[ \\t]{1,3}(?:confirmation|reference|number|code))?|confirmation[ \\t]{1,3}(?:number|no\\.)"),
  labelled("(?:order|invoice|receipt|ticket|case|account|transaction|shipment|tracking|customer|member|policy|device|trip|reservation)[ \\t]{0,3}(?:number\\b|no\\.|id\\b|#)"),
  /\b(?:account|id)[ \t]{0,3}:[ \t]{0,3}[A-Z-]{0,4}\d[A-Z0-9-]{0,30}/gi,
  /\bID[ \t#]{1,4}\d[\d-]{0,30}/g,
  /\bsteps?[ \t:#]{0,6}\d(?:[ ,]{1,3}\d){0,9}/gi,
  /\b(?:zip|postal|promo|discount|coupon|error|area|qr|source|country|dress)[ \t-]{0,3}codes?\b/gi,
  /(?<!\bcode[ \t:]{0,4})#[ \t]?\d[\d-]{0,30}/gi,
];

// Same length as the input, so candidate positions still index into the original text.
const maskDecoys = (text: string) => DECOYS.reduce((t, re) => t.replace(re, (m) => "~".repeat(m.length)), text);

export function extractCodes(subject: string, body: string): string[] {
  const best = new Map<string, number>(); // value -> score, in order of first appearance
  let subjectHasKeyword = false;
  const scan = (input: string, isSubject: boolean) => {
    const text = input.replace(/[^\S\r\n]/g, " "); // non-breaking and other spaces, one for one
    const masked = maskDecoys(text);
    const keywords = keywordEnds(masked);
    if (isSubject) subjectHasKeyword = keywords.length > 0;
    for (const m of masked.matchAll(CANDIDATE_RE)) {
      const raw = m[0];
      const value = m.groups?.digits ?? m.groups?.dashed ?? raw.replace(/[-\s]/g, "");
      if (!m.groups?.dashed && (value.length < 4 || value.length > 8)) continue;
      if (!/\d/.test(value)) continue;
      const at = m.index;
      const end = at + raw.length;
      // Short slices only: this runs once per candidate.
      const before = masked.slice(Math.max(0, at - 80), at);
      const after = masked.slice(end, end + 40);
      const stated = STATED.test(before) || STATED_AFTER.test(after);
      if (YEAR.test(value) && !stated) continue;
      // Lowercase is usually a word or an identifier, so it needs to be called the code.
      if (/[a-z]/.test(value) && !stated && !isSubject) continue;
      const ownLine = /(^|\n)[ \r]*$/.test(before) && /^[ \r]*(\n|$)/.test(after);
      const nearKeyword = keywords.some((k) => {
        if (k > at || at - k > 250) return false;
        const gap = masked.slice(k, at);
        return (gap.length <= REACH && !gap.includes("\n")) || (ownLine && isNearbyLine(gap));
      });
      const qualified =
        stated ||
        nearKeyword ||
        (USE_BEFORE.test(before) && USE_AFTER.test(after)) ||
        (!isSubject && subjectHasKeyword && ownLine);
      if (!qualified) continue;
      const score =
        (isSubject ? 5 : 0) +
        (stated ? 4 : 0) +
        (ownLine && !isSubject ? 2 : 0) +
        (/^\d{6}$/.test(value) ? 3 : 0) +
        (/^\d+$/.test(value) ? 1 : 0) +
        (/^(?=.*[A-Za-z])[A-Za-z0-9]{6}$/.test(value) ? 2 : 0); // mixed 6-char codes beat stray numbers
      best.set(value, Math.max(score, best.get(value) ?? 0));
    }
  };
  scan(subject, true);
  scan(body, false);
  const top = Math.max(...best.values());
  return [...best]
    .filter(([, score]) => score >= top - SCORE_MARGIN)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CODES)
    .map(([value]) => value);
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
  if (!isValidHost(host)) return "invalid_host"; // the URL parser lets ";", "$" and "!" through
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
