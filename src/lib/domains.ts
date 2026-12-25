// src/lib/domains.ts
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

function cleanHost(s: string): string | null {
  const h = s.trim().toLowerCase().replace(/\.$/, "");
  return HOST_RE.test(h) ? h : null;
}

// A lower-case ASCII (or punycode) host name with a TLD.
export const isValidHost = (host: string) => HOST_RE.test(host);

// Accepts a bare host or a URL. Uses the URL parser so tricks like "https://acme.com:x@evil.io" resolve to evil.io.
export function normalizeDomain(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  let host: string;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    if (u.username || u.password) return null;
    host = u.hostname;
  } catch {
    return null;
  }
  const h = cleanHost(host);
  return h ? h.replace(/^www\./, "") : null;
}

export function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

// The domain part of an email address, exactly as written (no URL cleanup, no www stripping).
export function domainOf(address: string): string | null {
  const at = address.lastIndexOf("@");
  if (at < 1) return null;
  return cleanHost(address.slice(at + 1));
}

// Suffixes under which unrelated parties register names. A compact subset of the Public Suffix List
// (ICANN multi-part TLDs plus common shared hosting); replace with the full list in a later phase.
const MULTI_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk",
  "com.au", "net.au", "org.au", "edu.au", "co.nz", "org.nz", "co.jp", "ne.jp", "or.jp",
  "com.br", "com.mx", "com.ar", "co.in", "co.za", "com.sg", "com.tr", "com.cn", "com.hk", "co.kr", "com.tw",
  "vercel.app", "github.io", "netlify.app", "pages.dev", "workers.dev", "herokuapp.com", "fly.dev",
  "web.app", "firebaseapp.com", "azurewebsites.net", "cloudfront.net", "appspot.com", "onrender.com",
  "glitch.me", "repl.co", "blogspot.com", "s3.amazonaws.com", "translate.goog",
]);

// Registrable domain ("site"): one label below the longest known public suffix.
export function baseDomain(host: string): string {
  const labels = host.toLowerCase().split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    if (MULTI_PART_SUFFIXES.has(labels.slice(i + 1).join("."))) return labels.slice(i).join(".");
  }
  return labels.slice(-2).join(".");
}

// A valid host that one party can register, i.e. not a TLD or a shared suffix like co.uk or github.io.
export function registrableHost(input: string): string | null {
  const h = cleanHost(input);
  return h && !MULTI_PART_SUFFIXES.has(h) ? h : null;
}
