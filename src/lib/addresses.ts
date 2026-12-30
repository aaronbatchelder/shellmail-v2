// src/lib/addresses.ts
import { randomString } from "./crypto";

// Role local parts that mail systems, abuse desks and people expect to reach the domain's operator. No inbox
// ever gets one, whatever the random draw.
export const RESERVED_LOCAL_PARTS: readonly string[] = [
  "abuse", "postmaster", "hostmaster", "webmaster", "security", "admin", "administrator", "root", "support", "info",
  "noreply", "no-reply", "mailer-daemon", "billing", "legal", "privacy", "dmarc", "help", "contact", "sales",
];

const RESERVED = new Set(RESERVED_LOCAL_PARTS);
export const isReservedLocalPart = (local: string) => RESERVED.has(local.toLowerCase());

const LOCAL_LENGTH = 10;

// A fresh random inbox address on `domain`: ten base32 characters (a-z, 2-7, never '+'), never a reserved one.
// Whether it was ever used before is the database's call (inboxes.address is unique, and migration 0016 keeps
// the addresses of removed rows), so callers draw again on a UNIQUE failure.
export function newAddress(domain: string): string {
  for (;;) {
    const local = randomString(LOCAL_LENGTH);
    if (!isReservedLocalPart(local)) return `${local}@${domain}`;
  }
}
