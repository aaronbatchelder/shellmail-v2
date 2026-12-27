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

// The sender address, or "" when the message does not name exactly one. With two From headers or two
// mailboxes, the receiving server may have authenticated a different one than we would pick.
function soleFrom(headers: { key: string; value: string }[]): string {
  const from = headers.filter((h) => h.key === "from");
  if (from.length !== 1) return "";
  const mailboxes = addressParser(from[0]!.value, { flatten: true });
  return mailboxes.length === 1 ? (mailboxes[0]!.address ?? "").toLowerCase() : "";
}

export async function parseEmail(raw: ArrayBuffer): Promise<ParsedEmail> {
  const e = await PostalMime.parse(raw);
  // postal-mime keeps space before the colon ("From :") in the key; other readers ignore it.
  const headers = e.headers.map((h) => ({ key: h.key.trim().toLowerCase(), value: h.value }));
  const fromAddress = soleFrom(headers);
  return {
    fromAddress,
    fromName: fromAddress ? (e.from?.name ?? "") : "",
    subject: e.subject ?? "",
    messageId: e.messageId ?? null,
    inReplyTo: e.inReplyTo ?? null,
    html: e.html ?? null,
    text: e.text ?? null,
    headers,
  };
}
