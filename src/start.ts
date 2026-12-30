// src/start.ts — the pieces of the no-signup first run (POST /v2/start) that more than one module needs.
import type { Env } from "./env";
import { hmacBase32 } from "./lib/crypto";
import { baseDomain, domainOf, hostMatches, registrableHost } from "./lib/domains";
import { HOUR } from "./lib/ratelimit";
import type { OwnerSettings } from "./settings";

export const SESSION_TTL_MS = 72 * HOUR;
export const DEMO_INBOX_TTL_MS = HOUR;
export const LINK_TTL_MS = 24 * HOUR;
// An approved session stays this long after approval, so an agent that polls late (one without a demo
// gets its token only from poll) still gets its token. Always past the session's 72 h.
export const APPROVED_SESSION_KEEP_MS = 7 * 24 * HOUR;

// RFC 8628 section 6.1: consonants only, so no word can be spelled and nothing looks like a digit.
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8; // 20^8, about 34.6 bits

// Rejection sampling: 240 is the largest multiple of 20 below 256, so every letter is equally likely.
export function newUserCode(): string {
  let out = "";
  while (out.length < USER_CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 240 && out.length < USER_CODE_LENGTH) out += USER_CODE_ALPHABET[b % 20];
    }
  }
  return out;
}

export const formatUserCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

// What a human may type or a link may carry: any case, with or without the dash or spaces.
export function parseUserCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[\s-]/g, "");
  return s.length === USER_CODE_LENGTH && [...s].every((ch) => USER_CODE_ALPHABET.includes(ch)) ? s : null;
}

export const SESSION_SECRET = /^sms_[a-z2-7]{32}$/;

// The session's agent token, derived from its secret, so the server never holds it in plaintext and poll can
// return the same token after approval. Only the session secret's holder can compute it.
export const agentTokenFor = async (sessionSecret: string) => `sma_${await hmacBase32(sessionSecret, "shellmail-agent-token")}`;

// The approval page's address, /go/<token>. Derived from the session id with a server secret
// (rateKeySecret), so poll can return the same URL while only sha256 of it is stored (start_sessions.verify_hash).
// It never carries the user code: the human types that code on the page, from what their own agent shows.
export const VERIFY_TOKEN = /^[a-z2-7]{32}$/;
export const verifyTokenFor = (serverSecret: string, sessionId: string) => hmacBase32(serverSecret, `shellmail go verify v1:${sessionId}`);
export const verifyUrlFor = (origin: string, token: string) => `${origin}/go/${token}`;

// "<channel>/<version>", as the ShellMail-Client header. Shown to the human on the approval page, so nothing
// else (no spaces, markup or prose) is kept.
const CLIENT_RE = /^[a-z][a-z0-9-]{0,30}\/[0-9A-Za-z.+-]{1,32}$/;
export const cleanClient = (v: unknown): string | null => (typeof v === "string" && CLIENT_RE.test(v.trim()) ? v.trim() : null);

// Fixed for every unclaimed owner: short-lived inboxes, and no body is ever written to R2.
export const UNCLAIMED_SETTINGS: OwnerSettings = { default_ttl: "1h", max_ttl: "1h", allow_keep: false, discard_bodies: true, audit_retention_days: 3 };

// owners.email is NOT NULL UNIQUE. .invalid is refused by POST /v2/owners, so nobody can sign up as one.
export const placeholderEmail = (ownerId: string) => `unclaimed+${ownerId}@unclaimed.invalid`;

// TRY_DOMAIN, if it is set to a host whose registrable domain is not DOMAIN's (blocklists record registrable
// domains, so a subdomain or a sibling subdomain would not keep the demo's reputation apart). Else null: no demo.
export function tryDomain(env: Env): string | null {
  const raw = env.TRY_DOMAIN?.trim().toLowerCase();
  const host = raw ? registrableHost(raw) : null;
  if (!host) return null;
  if (hostMatches(host, env.DOMAIN) || hostMatches(env.DOMAIN, host) || baseDomain(host) === baseDomain(env.DOMAIN)) return null;
  return host;
}

// The one address a demo inbox accepts mail from, and the sender of POST /v2/demo/send.
export function demoSender(env: Env): string {
  return (env.DEMO_FROM?.trim() || `demo@${env.DOMAIN}`).toLowerCase();
}

// The address owner codes and sign-in links come from (MAIL_FROM may be "Name <address>").
export function ownerSender(env: Env): string {
  const from = env.MAIL_FROM?.trim();
  const m = from ? /<([^<>\s]+)>\s*$/.exec(from) : null;
  return (m?.[1] || from || `noreply@${env.DOMAIN}`).toLowerCase();
}

// Whether a verified From may write to a demo inbox: the demo sender only, and never the owner-code sender,
// even if DEMO_FROM is set to it by mistake.
export const demoSenderAccepted = (env: Env, from: string | null) => {
  const f = from?.toLowerCase();
  return f === demoSender(env) && f !== ownerSender(env);
};

// Demo rules apply to every inbox not on DOMAIN (only demo inboxes are elsewhere, so this holds even if
// TRY_DOMAIN is later unset) and to every inbox of an owner who is not verified.
export const isDemoInbox = (env: Env, address: string, tier: string | null | undefined) =>
  tier !== "verified" || domainOf(address) !== env.DOMAIN.toLowerCase();

// "alice@gmail.com" -> "a•••@gmail.com": enough for a human to recognise their own address, not to read it.
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}
