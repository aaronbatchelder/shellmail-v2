// src/optout.ts — sites that asked ShellMail not to create inboxes for them (table site_optouts, migration 0018).
// A site opts itself out by publishing https://<site>/.well-known/shellmail-optout and asking POST /v2/optout
// to check it; an operator can also add one by hand (scripts/site-optout.mjs).
//
// The file format: plain text, at most 4 KB, served with status 200, whose first non-blank line is exactly
// `shellmail-optout` (case and surrounding spaces don't matter). Anything after that line is ignored, so a site can
// add a comment or a contact. The first line, not "contains": a catch-all page that echoes the path it was asked
// for would otherwise pass.
//
// Checking the file means fetching a URL built from input anyone can send, so the fetch is fenced in (SSRF):
// - The host is a registrable domain from the Public Suffix List, never an IP literal, a single label, a
//   special-use name (.local, .internal, .localhost, .arpa, ...) or one of ShellMail's own mail domains; it
//   carries no port, no credentials, and the path is fixed.
// - Before each request, the host's A and AAAA records are looked up over DNS-over-HTTPS, and every address must
//   be public (no private, loopback, link-local, CGNAT, multicast, documentation or reserved ranges, and for IPv6
//   only global unicast 2000::/3 outside its special blocks). No address at all, or a failed lookup, refuses.
// - https only. Redirects are followed by hand (redirect: "manual"), at most 3, and only to https on the same
//   host or its www., default port, no credentials; each new host is looked up again as above.
// - One 5-second budget for all of it, lookups and body included; the body is read at most 4 KB, then dropped.
// - No cookies, credentials or ShellMail headers are sent, and nothing from the response is stored or shown.
import type { Env } from "./env";
import { SPECIAL_USE_TLDS, baseDomain, normalizeDomain, registrableHost } from "./lib/domains";

export const OPTOUT_PATH = "/.well-known/shellmail-optout";
export const OPTOUT_MARKER = "shellmail-optout";
export const OPTOUT_MAX_BYTES = 4096;
export const OPTOUT_TIMEOUT_MS = 5000;
export const OPTOUT_MAX_REDIRECTS = 3;
const DOH = "https://cloudflare-dns.com/dns-query";
const MAX_INPUT = 300;

export type OptoutSource = "well_known" | "manual";
export type OptoutFailure = "unsafe_host" | "unreachable" | "http_status" | "redirect_refused" | "too_large" | "wrong_content";
export type OptoutCheck = { ok: true } | { ok: false; reason: OptoutFailure };

// The one place a request leaves the Worker for an opt-out check. Tests replace fetch().
export const optoutNet = {
  fetch(req: Request): Promise<Response> {
    return fetch(req);
  },
};

const ourDomains = (env: Env) =>
  [env.DOMAIN, env.TRY_DOMAIN, ...(env.EXTRA_MAIL_DOMAINS ?? "").split(",")]
    .map((d) => d?.trim().toLowerCase().replace(/\.$/, ""))
    .filter((d): d is string => !!d);

// The registrable domain a request to opt out names (acme.com for https://www.acme.com/x or login.acme.com),
// or null when it is not something one party can own and publish a file on.
export function optoutSite(input: unknown, env: Env): string | null {
  if (typeof input !== "string" || !input.trim() || input.length > MAX_INPUT) return null;
  const s = input.trim();
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    if (u.port || u.username || u.password || (u.protocol !== "https:" && u.protocol !== "http:")) return null;
  } catch {
    return null;
  }
  const host = normalizeDomain(s);
  const reg = host && registrableHost(host);
  if (!reg) return null;
  if (SPECIAL_USE_TLDS.includes(reg.slice(reg.lastIndexOf(".") + 1))) return null;
  const site = baseDomain(reg);
  if (ourDomains(env).some((d) => baseDomain(d) === site)) return null;
  return site;
}

export async function findOptout(db: D1Database, site: string): Promise<{ source: OptoutSource; created_at: string } | null> {
  return db.prepare("SELECT source, created_at FROM site_optouts WHERE site = ?").bind(site).first<{ source: OptoutSource; created_at: string }>();
}

// ---------------------------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------------------------

function parseV4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? o : null;
}

// Eight 16-bit groups, or null. No zone ids.
function parseV6(input: string): number[] | null {
  if (!/^[0-9a-f:.]+$/i.test(input) || !input.includes(":")) return null;
  let s = input;
  let tail: number[] = [];
  if (s.includes(".")) {
    const i = s.lastIndexOf(":");
    const v4 = parseV4(s.slice(i + 1));
    if (!v4) return null;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    s = s.slice(0, i + 1);
    if (!s.endsWith("::")) s = s.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const left = groups(halves[0]);
  const right = halves.length === 2 ? groups(halves[1]) : null;
  const all = [...left, ...(right ?? [])];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  const n = all.length + tail.length;
  if (right === null ? n !== 8 : n > 7) return null;
  const nums = (gs: string[]) => gs.map((g) => parseInt(g, 16));
  const fill = right === null ? [] : new Array<number>(8 - n).fill(0);
  return [...nums(left), ...fill, ...nums(right ?? []), ...tail];
}

// IPv4 blocks that are not on the public internet, as [first octet, second octet from, to, third octet or -1 for any].
const V4_BLOCKED: Array<[number, number, number, number]> = [
  [0, 0, 255, -1], [10, 0, 255, -1], [100, 64, 127, -1], [127, 0, 255, -1], [169, 254, 254, -1], [172, 16, 31, -1],
  [192, 0, 0, 0], [192, 0, 0, 2], [192, 88, 88, 99], [192, 168, 168, -1], [198, 18, 19, -1], [198, 51, 51, 100], [203, 0, 0, 113],
];

function publicV4(o: number[]): boolean {
  const [a, b, c] = o as [number, number, number, number];
  if (a >= 224) return false; // multicast, reserved, broadcast
  return !V4_BLOCKED.some(([x, lo, hi, z]) => a === x && b >= lo && b <= hi && (z === -1 || c === z));
}

// Only global unicast (2000::/3), less its special blocks: 2001::/23 (protocol assignments, Teredo),
// 2001:db8::/32 and 3fff::/20 (documentation), 2002::/16 (6to4, which can wrap any IPv4 address).
function publicV6(g: number[]): boolean {
  const [a, b] = g as [number, number];
  if ((a & 0xe000) !== 0x2000) return false;
  if (a === 0x2001 && (b < 0x0200 || b === 0x0db8)) return false;
  if (a === 0x2002) return false;
  if (a === 0x3fff && b < 0x1000) return false;
  return true;
}

export function isPublicIp(ip: string): boolean {
  const v4 = parseV4(ip);
  if (v4) return publicV4(v4);
  const v6 = parseV6(ip);
  return v6 ? publicV6(v6) : false;
}

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

class Refused extends Error {
  constructor(public reason: OptoutFailure) {
    super(reason);
  }
}

// Rejects as soon as the signal aborts, whatever `p` is doing.
function bounded<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Refused("unreachable"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Refused("unreachable"));
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function addresses(host: string, type: "A" | "AAAA", signal: AbortSignal): Promise<string[]> {
  const url = `${DOH}?name=${encodeURIComponent(host)}&type=${type}`;
  let body: { Status?: unknown; Answer?: Array<{ type?: unknown; data?: unknown }> };
  try {
    const res = await bounded(optoutNet.fetch(new Request(url, { headers: { Accept: "application/dns-json" }, signal })), signal);
    if (!res.ok) throw new Refused("unsafe_host");
    body = await bounded(res.json(), signal);
  } catch (error) {
    throw error instanceof Refused && error.reason === "unreachable" ? error : new Refused("unsafe_host");
  }
  if (body.Status !== 0) throw new Refused("unsafe_host");
  const want = type === "A" ? 1 : 28;
  return (body.Answer ?? []).filter((a) => a.type === want && typeof a.data === "string").map((a) => a.data as string);
}

// Every address the host resolves to is public, and there is at least one.
async function assertPublicHost(host: string, signal: AbortSignal): Promise<void> {
  const all = [...(await addresses(host, "A", signal)), ...(await addresses(host, "AAAA", signal))];
  if (!all.length || !all.every(isPublicIp)) throw new Refused("unsafe_host");
}

function nextUrl(location: string | null, current: URL, site: string): URL {
  if (!location) throw new Refused("redirect_refused");
  let u: URL;
  try {
    u = new URL(location, current);
  } catch {
    throw new Refused("redirect_refused");
  }
  const sameSite = u.hostname === site || u.hostname === `www.${site}`;
  if (u.protocol !== "https:" || u.port || u.username || u.password || !sameSite) throw new Refused("redirect_refused");
  return u;
}

async function readCapped(res: Response, signal: AbortSignal): Promise<Uint8Array> {
  const declared = Number(res.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > OPTOUT_MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new Refused("too_large");
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await bounded(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > OPTOUT_MAX_BYTES) throw new Refused("too_large");
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export function hasMarker(text: string): boolean {
  const first = text.replace(/^\uFEFF/, "").split(/\r?\n/).find((l) => l.trim() !== "");
  return first?.trim().toLowerCase() === OPTOUT_MARKER;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Fetches https://<site>/.well-known/shellmail-optout under the guards above. `site` must come from optoutSite().
export async function checkWellKnown(site: string): Promise<OptoutCheck> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), OPTOUT_TIMEOUT_MS);
  const signal = ctl.signal;
  try {
    let url = new URL(`https://${site}${OPTOUT_PATH}`);
    const checked = new Set<string>();
    for (let redirects = 0; ; redirects++) {
      if (!checked.has(url.hostname)) {
        await assertPublicHost(url.hostname, signal);
        checked.add(url.hostname);
      }
      let res: Response;
      try {
        res = await bounded(
          optoutNet.fetch(new Request(url.toString(), { method: "GET", redirect: "manual", signal, headers: { Accept: "text/plain", "User-Agent": "ShellMail-optout-check" } })),
          signal,
        );
      } catch (error) {
        throw error instanceof Refused ? error : new Refused("unreachable");
      }
      if (REDIRECTS.has(res.status)) {
        await res.body?.cancel().catch(() => undefined);
        if (redirects >= OPTOUT_MAX_REDIRECTS) throw new Refused("redirect_refused");
        url = nextUrl(res.headers.get("Location"), url, site);
        continue;
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw new Refused("http_status");
      }
      const bytes = await readCapped(res, signal);
      return hasMarker(new TextDecoder().decode(bytes)) ? { ok: true } : { ok: false, reason: "wrong_content" };
    }
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    return { ok: false, reason: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}
