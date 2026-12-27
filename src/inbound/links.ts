import { baseDomain, isValidHost } from "../lib/domains";

export interface LinkResult {
  kept: { url: string; host: string; rank: number }[];
  // `rank` is what another domain's link would have had on its own domain's mail: above 0 only for a
  // verification-like link that is not boilerplate. 0 for every other refusal.
  ignored: { url: string; host: string | null; reason: string; rank: number }[];
}

const VERIFY_HINT = /verif|confirm|activat|magic|token|log[-_]?in|sign[-_]?in|one[-_]?time|auth|reset/i;
// The same in prose, where a URL itself says nothing: "Here's your magic link:".
const ACTION_WORDS = /\b(?:sign(?:ing)?[ -]?in|log(?:ging)?[ -]?in|magic link|verif\w*|confirm\w*|activat\w*|reset)\b/i;
const LOOK_BACK = 200; // characters before a bare URL read for those words
const BOILERPLATE = /unsubscribe|privacy|terms|preferences|legal|cookie/i;
const UNSUBSCRIBE = /(?<![a-z])unsubscribe(?![a-z])/i; // as a whole word: tokens contain anything
// A bare URL ends at a ")" that nothing in it opened, so "(see https://x)" and "Markdown](https://x)" work.
// The alternatives start with different characters, except a lone "(" which is only tried when no pair fits.
const BARE_URL = /https?:\/\/(?:[^\s<>"'()\]]|\([^\s<>"'()\]]*\)|\()+/gi;
const TRAILING = /(?<![.,;:!?(])[.,;:!?(]+$/; // sentence punctuation
// In a query key or value, or a subdomain label. Never the registrable domain, which may be anyone's name.
function saysUnsubscribe(u: URL, host: string): boolean {
  const subdomain = host.slice(0, -(baseDomain(host)?.length ?? host.length));
  return UNSUBSCRIBE.test(subdomain) || [...u.searchParams].some(([key, value]) => UNSUBSCRIBE.test(key) || UNSUBSCRIBE.test(value));
}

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
  // Other boilerplate words count in the path only: a site can be called legalzoom.com.
  if (BOILERPLATE.test(u.pathname) || saysUnsubscribe(u, host)) return "boilerplate";
  return null;
}

// Do the words before the URL at `at`, on its line or the last non-empty line above, ask for an action?
// Words that introduce another URL don't count for this one.
function introduced(text: string, at: number): boolean {
  const lines = text.slice(Math.max(0, at - LOOK_BACK), at).split("\n");
  const same = lines.pop()!.replace(BARE_URL, " ");
  const above = lines.filter((line) => line.trim()).pop() ?? "";
  return ACTION_WORDS.test(same) || (!above.includes("://") && ACTION_WORDS.test(above));
}

// `site` is the inbox's declared domain if it has one, otherwise the sender's domain. `actionHrefs` are
// those whose label says to sign in or confirm: they rank like a URL that says so.
export function extractLinks(hrefs: string[], text: string, site: string | null, actionHrefs: string[] = []): LinkResult {
  const actions = new Set(actionHrefs.map((raw) => URL.parse(raw)?.href));
  const bare: string[] = [];
  for (const m of text.matchAll(BARE_URL)) {
    const url = m[0].replace(TRAILING, "");
    bare.push(url);
    if (introduced(text, m.index)) actions.add(URL.parse(url)?.href);
  }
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
    const rank = actions.has(url) || VERIFY_HINT.test(url) ? 10 : 0;
    if (!reason) out.kept.push({ url, host, rank });
    else out.ignored.push({ url, host, reason, rank: reason === "other_domain" && !refusal(u, host, host) ? rank : 0 });
  }
  out.kept.sort((a, b) => b.rank - a.rank);
  return out;
}
