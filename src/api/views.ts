import { senderSite } from "../lib/domains";

export interface MessageRow {
  id: string;
  received_at: string;
  from_address: string | null;
  sender_domain: string | null;
  sender_site: string | null;
  sender_verified: number;
  subject: string | null;
  flags_json: string;
  ignored_reported_at: string | null;
}

export interface ExtractionRow {
  kind: "code" | "link";
  value: string;
}

const MAX_SUBJECT = 120;

// Why a message's content is kept from the agent.
export type Withheld = "other_domain" | "sender_unverified" | "site_opted_out" | "unparsed";

// What an agent may see about a message it must not act on: nothing the sender wrote.
export function withheldView(m: MessageRow, reason: Withheld) {
  return {
    email_id: m.id,
    received_at: m.received_at,
    sender_site: senderSite(m.sender_domain),
    sender_verified: m.sender_verified === 1,
    flags: JSON.parse(m.flags_json) as string[],
    withheld: reason,
  };
}

// The Sandbox view: everything an agent may see about a message. Never a body. The subject and From
// address are sender-written text, so they are shown only when the sender is verified (and the subject only when
// stored: one the sender's signature does not cover is not).
export function sandboxView(m: MessageRow, ex: ExtractionRow[]) {
  const verified = m.sender_verified === 1;
  return {
    email_id: m.id,
    received_at: m.received_at,
    from: verified ? m.from_address : null,
    sender_domain: m.sender_domain,
    sender_verified: verified,
    subject: verified && m.subject !== null ? m.subject.slice(0, MAX_SUBJECT).replace(/[\uD800-\uDBFF]$/, "") : null,
    codes: ex.filter((e) => e.kind === "code").map((e) => e.value),
    links: ex.filter((e) => e.kind === "link").map((e) => e.value),
    flags: JSON.parse(m.flags_json) as string[],
  };
}
