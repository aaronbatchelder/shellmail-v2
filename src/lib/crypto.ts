// src/lib/crypto.ts
const B32 = "abcdefghijklmnopqrstuvwxyz234567";

export function randomString(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += B32[b & 31];
  return out;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomString(16)}`;
}

// smo_: owner key. sma_: v2 agent token. sms_: start session secret (Stage A).
// sm_: v1-style agent token (reissued by POST /api/recover; v1 issued the rest).
export function newSecret(prefix: "smo" | "sma" | "sms" | "sm"): string {
  return `${prefix}_${randomString(32)}`;
}

// Base32 of SHA-256, cut to `length` characters.
export async function sha256B32(input: string, length = 16): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  let out = "";
  for (let i = 0; i < length; i++) out += B32[digest[i]! & 31];
  return out;
}

// The same input always gives the same id, so a migration can be run again without making duplicates.
export async function stableId(prefix: string, input: string): Promise<string> {
  return `${prefix}_${await sha256B32(`${prefix}:${input}`)}`;
}

export async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(message)));
}

export const toHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// Base32 of HMAC-SHA256(key, message), `length` characters (at most 32).
export async function hmacBase32(key: string, message: string, length = 32): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(message)));
  let out = "";
  for (const b of sig.slice(0, length)) out += B32[b & 31];
  return out;
}

export function randomCode6(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return n.toString().padStart(6, "0");
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
