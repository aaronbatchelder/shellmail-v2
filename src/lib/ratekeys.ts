// src/lib/ratekeys.ts — what a rate limit counts. Keys only: nothing here is stored as the user's data.
import type { Env } from "../env";
import { ApiError } from "./errors";

const GMAIL = ["gmail.com", "googlemail.com"];

// One person's addresses share a bucket: every domain drops a +tag, and Gmail also ignores dots and
// treats googlemail.com as gmail.com. Takes an already-lowercased, valid address.
export function rateIdentity(email: string): string {
  const at = email.lastIndexOf("@");
  let local = email.slice(0, at);
  let domain = email.slice(at + 1);
  const plus = local.indexOf("+");
  // A leading '+' is the name itself, not a tag: dropping it would put every "+x@" in one bucket.
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL.includes(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

function parseV4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
}

// Eight 16-bit groups, or null if this is not an IPv6 address.
function parseV6(input: string): number[] | null {
  let s = input.replace(/%.*$/, "");
  let v4tail: number[] = [];
  if (s.includes(".")) {
    // A dotted IPv4 tail (::ffff:1.2.3.4) stands for the last two groups.
    const lastColon = s.lastIndexOf(":");
    const v4 = parseV4(s.slice(lastColon + 1));
    if (lastColon < 0 || !v4) return null;
    v4tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    const rest = s.slice(0, lastColon + 1);
    s = rest.endsWith("::") ? rest : rest.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const head = groups(halves[0]!);
  const tail = halves.length === 2 ? groups(halves[1]!) : [];
  if (![...head, ...tail].every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  const known = head.length + tail.length + v4tail.length;
  if (halves.length === 2 ? known > 7 : known !== 8) return null;
  const fill = Array<number>(8 - known).fill(0);
  return [...head.map((g) => parseInt(g, 16)), ...(halves.length === 2 ? fill : []), ...tail.map((g) => parseInt(g, 16)), ...v4tail];
}

// The networks one requester controls cheaply: the /32 or /64 they are on (narrow), and the /24 or /48
// around it (wide). Anything unparsable is a bucket of its own.
export function ipPrefixes(ip: string): { narrow: string; wide: string } {
  const v4 = parseV4(ip);
  const v6 = v4 ? null : parseV6(ip);
  const mapped = v6 && v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
  const octets = v4 ?? (mapped ? [v6[6]! >> 8, v6[6]! & 255, v6[7]! >> 8, v6[7]! & 255] : null);
  if (octets) return { narrow: `4/32:${octets.join(".")}`, wide: `4/24:${octets.slice(0, 3).join(".")}` };
  if (v6) {
    const hex = v6.map((g) => g.toString(16));
    return { narrow: `6/64:${hex.slice(0, 4).join(":")}`, wide: `6/48:${hex.slice(0, 3).join(":")}` };
  }
  return { narrow: `?:${ip}`, wide: `?:${ip}` };
}

// Without a secret, a fixed key still keeps raw IPs and emails out of rate_events, but anyone who knows it
// can test guesses against a stored digest. So only the memory mailer (tests, local dev) may run without one.
const DEV_RATE_KEY = "shellmail-dev-rate-key-not-secret";
const hmacKeys = new Map<string, Promise<CryptoKey>>();
let warnedNoSecret = false;

export function rateKeySecret(env: Env): string {
  if (env.RATE_KEY_SECRET) return env.RATE_KEY_SECRET;
  if (env.MAILER_MODE !== "memory") {
    console.error("rate_key_secret_missing");
    throw new ApiError(503, "rate_limit_unavailable", "This server cannot check rate limits right now.", "Ask whoever runs it to set RATE_KEY_SECRET.");
  }
  if (!warnedNoSecret) {
    warnedNoSecret = true;
    console.warn("rate_key_secret_unset");
  }
  return DEV_RATE_KEY;
}

function hmacKey(secret: string): Promise<CryptoKey> {
  let key = hmacKeys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    hmacKeys.set(secret, key);
  }
  return key;
}

// HMAC-SHA256(secret, value), hex.
export async function rateDigest(secret: string, value: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(value));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Digests of both buckets' prefixes. The raw IP is never part of a key.
export async function ipBuckets(ip: string, secret: string): Promise<{ narrow: string; wide: string }> {
  const { narrow, wide } = ipPrefixes(ip);
  return { narrow: await rateDigest(secret, narrow), wide: await rateDigest(secret, wide) };
}

// The per-email bucket: a digest of the identity, so rate_events holds no address. Domain-separated from
// the IP prefixes, which use the same secret.
export const emailRateKey = (secret: string, email: string) => rateDigest(secret, `email:${rateIdentity(email)}`);
