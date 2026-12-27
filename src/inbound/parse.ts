// src/inbound/parse.ts
import PostalMime, { addressParser } from "postal-mime";

export interface ParsedEmail {
  fromAddress: string;
  fromName: string;
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string | null;
  html: string | null;
  text: string | null;
  headers: { key: string; value: string }[];
  headerMalformed: boolean;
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

const FIELD = /^[!-9;-~]+:/; // a name of printable ASCII other than ":", then ":"
const CONTINUATION = /^[ \t]+[^ \t]/; // a line of only whitespace ends the block for some readers

// postal-mime ends the header block at a line it can't read, at a bare-LF blank line, and folds on a bare CR. A DKIM
// verifier may read on, and check headers further down than the ones we see. So the block, up to the first
// CRLFCRLF, has to be one that can be read only one way, and hold as many fields as the parser found.
// Where the first CRLFCRLF starts, or -1 if a NUL, bare LF or bare CR comes first: then the block is malformed
// anyway, and the body (up to the whole message) is never scanned or decoded.
function headerEnd(bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0 || b === 10) return -1;
    if (b === 13) {
      if (bytes[i + 1] !== 10) return -1;
      if (bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
      i++;
    }
  }
  return -1;
}

function isHeaderMalformed(raw: ArrayBuffer, parsedFields: number): boolean {
  const bytes = new Uint8Array(raw);
  const end = headerEnd(bytes);
  if (end <= 0) return true;
  const lines = new TextDecoder("latin1").decode(bytes.subarray(0, end)).split("\r\n");
  let fields = 0;
  for (const [i, line] of lines.entries()) {
    if (/[\r\n\0]/.test(line)) return true;
    if (FIELD.test(line)) fields++;
    else if (i === 0 || !CONTINUATION.test(line)) return true;
  }
  return fields !== parsedFields;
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
    references: e.references ?? null,
    html: e.html ?? null,
    text: e.text ?? null,
    headers,
    headerMalformed: isHeaderMalformed(raw, headers.length),
  };
}
