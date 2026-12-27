// src/inbound/forgery.ts
// Which kind of forgery a stored message is, for counting only (src/metrics.ts). Nothing here changes
// what an agent sees: that is decided in wait_for_code and list_emails.
// A heuristic: spoofed_anchor also counts real senders that pass only SPF (shown as unverified), and
// other_site_code counts any mail from another site carrying a code or a verification-like link. Good for spotting spikes.
import { baseDomain } from "../lib/domains";

export type ForgeryReason = "spoofed_anchor" | "other_site_code" | "unverified_code";

interface Stored {
  verified: boolean;
  senderDomain: string | null;
  codes: readonly string[];
  links: { kept: readonly unknown[]; ignored: readonly { reason: string; rank: number }[] };
}

export function forgeryReason(s: Stored, forDomain: string | null): ForgeryReason | null {
  const site = s.senderDomain === null ? null : baseDomain(s.senderDomain);
  const anchor = forDomain === null ? null : baseDomain(forDomain);
  if (site === null) return null; // unparsed or no From domain: nothing to attribute
  if (anchor !== null && site === anchor) return s.verified ? null : "spoofed_anchor";
  // As wait_for_code's has_extraction: another domain's link counts only if it looks like a verification link.
  const actionable = s.codes.length > 0 || s.links.kept.length > 0 || s.links.ignored.some((l) => l.reason === "other_domain" && l.rank > 0);
  if (!actionable) return null;
  if (anchor !== null) return "other_site_code";
  return s.verified ? null : "unverified_code";
}
