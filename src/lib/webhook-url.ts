// src/lib/webhook-url.ts
// Explicit extensions: scripts/migrate-v1.mjs loads this file in Node too.
import { baseDomain, isValidHost } from "./domains.ts";
import { specialUseHost } from "./owner-email.ts";

// Shared hosting suffixes where anyone can stand up a receiver next to ours, including this service's own
// Workers: a webhook there could be pointed back at a ShellMail Worker.
const BLOCKED_SUFFIXES = ["workers.dev", "pages.dev"];

// https only, a real public host name (no IP literals, localhost or special-use names such as .local,
// .internal, .test), no credentials, no port other than 443, and not this service's own zone (nor the zone of
// any other domain it receives mail on, such as Stage A's TRY_DOMAIN) or a Workers host.
export function webhookUrlProblem(raw: unknown, serviceDomain: string, otherDomains: (string | undefined)[] = []): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return "must be an https URL of at most 2048 characters";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be an https URL";
  }
  if (u.protocol !== "https:") return "must use https";
  if (u.username || u.password) return "must not contain credentials";
  if (u.port && u.port !== "443") return "must use the standard https port";
  const host = u.hostname.toLowerCase();
  if (!isValidHost(host) || specialUseHost(host)) return "must name a public host, not an IP address, localhost or a special-use name";
  const zones = [serviceDomain, ...otherDomains].filter((d): d is string => Boolean(d?.trim())).map((d) => baseDomain(d.trim().toLowerCase()));
  if (zones.includes(baseDomain(host))) return "must not point at this service";
  if (BLOCKED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) return "must not point at a workers.dev or pages.dev host";
  return null;
}
