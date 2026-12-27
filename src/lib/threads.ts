// src/lib/threads.ts
// Explicit extension: Node also loads this file, for scripts/migrate-v1.mjs.
import { sha256B32 } from "./crypto.ts";

// The first <message-id> in a header value, lower-cased; or the trimmed value when it has none.
function firstId(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const m = /<([^<>\s]+)>/.exec(value);
  return (m ? m[1]! : value.trim()).toLowerCase();
}

// A conversation's id: a hash of its first message's Message-ID, taken from References, else In-Reply-To,
// else the message's own Message-ID. `fallback` (our own message id) is used when there is none.
// Hashed, so it is safe in a URL and says nothing of the headers.
export async function threadIdOf(h: { references?: string | null; inReplyTo?: string | null; messageId?: string | null }, fallback: string): Promise<string> {
  const root = firstId(h.references) ?? firstId(h.inReplyTo) ?? firstId(h.messageId);
  return `th_${await sha256B32(root ?? `own:${fallback}`)}`;
}

export const THREAD_ID = /^th_[a-z2-7]{16}$/;

// A well-formed message id as it appears in a header: angle brackets around printable US-ASCII other than
// "<" and ">" (no space, control, DEL or non-ASCII, RFC 5322), not absurdly long.
export const MESSAGE_ID = /^<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>$/;
const IDS = /<[\x21-\x3b\x3d\x3f-\x7e]{1,250}>/g;

// The valid message ids in a header value, in order.
export const messageIds = (value: string | null | undefined): string[] => (value ? value.match(IDS) ?? [] : []);

// In-Reply-To and References for a reply to `original` (RFC 5322 section 3.6.4): the parent's References
// (else its In-Reply-To) followed by its Message-ID. Ids that are not well formed are dropped; the root and
// the latest ids are kept when the list is long, so the header stays under 998 characters.
export function replyHeaders(original: { messageId: string | null; inReplyTo: string | null; references: string | null }): { inReplyTo: string | null; references: string | null } {
  const parent = original.messageId && MESSAGE_ID.test(original.messageId.trim()) ? original.messageId.trim() : null;
  if (!parent) return { inReplyTo: null, references: null };
  const chain = messageIds(original.references);
  const ids = [...(chain.length ? chain : messageIds(original.inReplyTo)), parent];
  const unique = ids.filter((id, i) => ids.indexOf(id) === i);
  const kept = [...unique];
  while (kept.length > 2 && kept.join(" ").length > 900) kept.splice(1, 1);
  return { inReplyTo: parent, references: kept.join(" ") };
}
