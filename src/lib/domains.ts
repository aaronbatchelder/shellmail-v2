import { getDomain, getPublicSuffix } from "tldts";

// src/lib/domains.ts
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

function cleanHost(s: string): string | null {
  const h = s.trim().toLowerCase().replace(/\.$/, "");
  return HOST_RE.test(h) ? h : null;
}

// Special-use and private TLDs (RFC 2606, 6761, 6762, 7686; ICANN's .internal) and .arpa: nothing public lives there.
export const SPECIAL_USE_TLDS: readonly string[] = ["invalid", "test", "example", "localhost", "local", "onion", "internal", "arpa"];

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
  if (!h?.startsWith("www.")) return h;
  // www.com is a site of its own: what is left of it is only a suffix.
  return registrableHost(h.slice(4)) ?? h;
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

// Suffixes under which unrelated parties register names come from the Public Suffix List (bundled by
// tldts), including its private section (github.io, myshopify.com, s3.amazonaws.com…).
const PSL = { allowPrivateDomains: true };

// Registrable domain ("site"): one label below the public suffix. A host with none is its own site.
export function baseDomain(host: string): string {
  const h = host.toLowerCase();
  return getDomain(h, PSL) ?? h;
}

// What is named of a sender that is not trusted: the registrable domain only, since the labels in front of it
// are free text the sender chose.
export const senderSite = (domain: string | null) => domain && baseDomain(domain);

// A valid host that one party can register, i.e. not a TLD or a shared suffix like co.uk or github.io.
export function registrableHost(input: string): string | null {
  const h = cleanHost(input);
  return h && getDomain(h, PSL) !== null && getPublicSuffix(h, PSL) !== h ? h : null;
}

// A DKIM d= value. Looser than registrableHost: the owner of a private-section suffix (supabase.co) signs as
// itself, and holds that name's keys. Only real (ICANN) public suffixes are refused.
export function signingDomain(input: string): string | null {
  const h = cleanHost(input);
  return h && getPublicSuffix(h, { allowPrivateDomains: false }) !== h ? h : null;
}
