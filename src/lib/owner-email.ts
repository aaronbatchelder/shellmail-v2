// src/lib/owner-email.ts
// Which emails may own an account. Shared by owner signup (src/api/owners.ts), v1 recovery
// (src/api/v1/account.ts) and the migration (scripts/lib/migrate.ts, run in Node: explicit extension).
import { hostMatches, isValidHost } from "./domains.ts";

// ASCII only: a mail system may fold Unicode look-alikes (fullwidth letters, long s, soft hyphen, zero-width
// space, the ideographic full stop) into another domain, ours included, after this check has passed.
// The local part is RFC 5322 atext and dots, apostrophes allowed (o'brien@), without '%' or '!' (old source routing and UUCP bang paths).
// No comments, quotes, brackets or address literals anywhere.
const LOCAL_RE = /^[a-z0-9#$&'*+\-./=?^_`{|}~]{1,64}$/;

// Special-use and private TLDs (RFC 2606, 6761, 6762, 7686; ICANN's .internal) and .arpa: no public mailbox.
export const RESERVED_TLDS = ["invalid", "test", "example", "localhost", "local", "onion", "internal", "arpa"];

export const specialUseHost = (host: string) => RESERVED_TLDS.includes(host.slice(host.lastIndexOf(".") + 1));

type EmailEnv = { DOMAIN: string; TRY_DOMAIN?: string; RESERVED_EMAIL_DOMAINS?: string };

// Our own inboxes (demo inboxes on TRY_DOMAIN included) can receive the code mail, so an agent could sign
// itself up as a new owner with one.
export function reservedEmailDomain(domain: string, env: EmailEnv): boolean {
  if (specialUseHost(domain)) return true;
  const extra = (env.RESERVED_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
  return [env.DOMAIN, env.TRY_DOMAIN?.trim().toLowerCase(), ...extra].some((d) => d && hostMatches(domain, d));
}

// "invalid": not an address we accept; "reserved": on a ShellMail or special-use domain; null: fine.
export function ownerEmailProblem(email: string, env: EmailEnv): "invalid" | "reserved" | null {
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1);
  if (at < 1 || !LOCAL_RE.test(email.slice(0, at)) || !isValidHost(domain)) return "invalid";
  return reservedEmailDomain(domain, env) ? "reserved" : null;
}
