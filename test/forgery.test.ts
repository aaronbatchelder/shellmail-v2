import { expect, it } from "vitest";
import { forgeryReason } from "../src/inbound/forgery";

type Ignored = { reason: string; rank: number };
const VERIFY_LIKE: Ignored = { reason: "other_domain", rank: 10 };
const msg = (o: { verified: boolean; senderDomain: string | null; codes?: string[]; kept?: number; ignored?: number | Ignored[] }) => ({
  verified: o.verified,
  senderDomain: o.senderDomain,
  codes: o.codes ?? [],
  links: { kept: Array(o.kept ?? 0).fill({}), ignored: Array.isArray(o.ignored) ? o.ignored : Array(o.ignored ?? 0).fill(VERIFY_LIKE) },
});

it.each([
  ["an unverified sender on the anchor's site", msg({ verified: false, senderDomain: "mail.acme.com" }), "acme.com", "spoofed_anchor"],
  ["a verified sender on another site, with a code", msg({ verified: true, senderDomain: "acme-c0m.com", codes: ["111111"] }), "acme.com", "other_site_code"],
  ["a verified sender on another site, with a link", msg({ verified: true, senderDomain: "acme-c0m.com", ignored: 1 }), "acme.com", "other_site_code"],
  ["an unverified sender with a code, no anchor", msg({ verified: false, senderDomain: "other.com", codes: ["111111"] }), null, "unverified_code"],
  ["the real sender", msg({ verified: true, senderDomain: "acme.com", codes: ["111111"] }), "acme.com", null],
  ["another site with nothing to act on", msg({ verified: true, senderDomain: "news.example", kept: 0 }), "acme.com", null],
  // Only what wait_for_code would report counts: not footer, logo or unsubscribe links.
  ["another site with only footer links", msg({ verified: true, senderDomain: "news.example", ignored: [{ reason: "other_domain", rank: 0 }] }), "acme.com", null],
  ["another site with only boilerplate links", msg({ verified: true, senderDomain: "news.example", ignored: [{ reason: "boilerplate", rank: 0 }] }), "acme.com", null],
  ["an unverified sender with only a boilerplate link, no anchor", msg({ verified: false, senderDomain: "other.com", ignored: [{ reason: "boilerplate", rank: 0 }] }), null, null],
  ["unparsed mail", msg({ verified: false, senderDomain: null }), "acme.com", null],
  ["a verified sender, no anchor", msg({ verified: true, senderDomain: "acme.com", codes: ["111111"] }), null, null],
] as const)("%s", (_name, summary, forDomain, expected) => {
  expect(forgeryReason(summary, forDomain)).toBe(expected);
});
