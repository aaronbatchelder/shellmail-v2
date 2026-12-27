// src/inbound/parse.ts
import PostalMime, { addressParser } from "postal-mime";

export interface ParsedEmail {
  fromAddress: string;
  fromName: string;
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  html: string | null;
  text: string | null;
  headers: { key: string; value: string }[];
}

// The sender, or empty strings when the message does not name exactly one address. With two From headers or
// two mailboxes, the receiving server may have authenticated a different one than we would pick.
// Name and address come from the same mailbox (postal-mime's `from` can differ: groups, "From :").
function soleFrom(headers: { key: string; value: string }[]): { address: string; name: string } {
  const none = { address: "", name: "" };
  const from = headers.filter((h) => h.key === "from");
  if (from.length !== 1) return none;
  const mailboxes = addressParser(from[0]!.value, { flatten: true });
  const address = mailboxes.length === 1 ? mailboxes[0]!.address?.toLowerCase() : undefined;
  return address ? { address, name: mailboxes[0]!.name } : none;
}

export async function parseEmail(raw: ArrayBuffer): Promise<ParsedEmail> {
  const e = await PostalMime.parse(raw);
  // postal-mime keeps space before the colon ("From :") in the key; other readers ignore it.
  const headers = e.headers.map((h) => ({ key: h.key.trim().toLowerCase(), value: h.value }));
  const sender = soleFrom(headers);
  return {
    fromAddress: sender.address,
    fromName: sender.name,
    subject: e.subject ?? "",
    messageId: e.messageId ?? null,
    inReplyTo: e.inReplyTo ?? null,
    html: e.html ?? null,
    text: e.text ?? null,
    headers,
  };
}
