// src/inbound/auth-results.ts
import { addressParser } from "postal-mime";
import { senderSite, signingDomain } from "../lib/domains";

// One reported DKIM pass, with what names the signature it was for.
export interface DkimPass {
  d: string; // empty when header.d is missing or cannot be a signer
  s: string | null; // selector
  b: string | null; // the first characters of the signature, when the server writes them
}

export interface AuthResults {
  trusted: boolean;
  dkimPass: string[];
  passes: DkimPass[]; // every pass reported, before dkimPass's cross-checks
  spf: string | null;
  dmarc: string | null;
  dmarcFrom: string | null;
  dmarcUnsafe?: true; // DMARC alone must not verify, see readAuthResults
}

const UNTRUSTED: AuthResults = { trusted: false, dkimPass: [], passes: [], spf: null, dmarc: null, dmarcFrom: null };

// Splits a header value into ";" sections of words. Comments are dropped and a quoted string stays
// part of its word, because both can carry sender-chosen text (e.g. smtp.mailfrom="a; dkim=pass"@x).
// `opaque` marks the sections holding either. Returns null when a quote or comment never closes.
function tokenize(value: string): { sections: string[][]; opaque: Set<number> } | null {
  const sections: string[][] = [[]];
  const opaque = new Set<number>();
  let word = "";
  let quoted = false;
  let depth = 0;
  const endWord = () => {
    if (word) sections[sections.length - 1]!.push(word);
    word = "";
  };
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === "\\" && (quoted || depth > 0)) {
      if (quoted) word += c + (value[i + 1] ?? "");
      i++;
    } else if (quoted) {
      word += c;
      quoted = c !== '"';
    } else if (depth > 0) {
      if (c === "(") depth++;
      else if (c === ")") depth--;
    } else if (c === '"') {
      word += c;
      quoted = true;
      opaque.add(sections.length - 1);
    } else if (c === "(") {
      endWord();
      opaque.add(sections.length - 1);
      depth = 1;
    } else if (c === ";") {
      endWord();
      sections.push([]);
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === "=") {
      // RFC 8601 allows whitespace around "=".
      if (!word) word = sections[sections.length - 1]!.pop() ?? "";
      word += c;
      while (/\s/.test(value[i + 1] ?? "")) i++;
    } else {
      word += c;
    }
  }
  if (quoted || depth > 0) return null;
  endWord();
  return { sections, opaque };
}

type Headers = { key: string; value: string }[];
type Signature = Map<string, string>;

const tagDomain = (d: string) => d.toLowerCase().replace(/\.$/, "");

// The tags of the message's own DKIM-Signature headers, without whitespace. One that repeats a tag is left out.
function signatures(headers: Headers): Signature[] {
  const out: Signature[] = [];
  for (const h of headers) {
    if (h.key !== "dkim-signature") continue;
    const tags: Signature = new Map();
    let repeated = false;
    for (const tag of h.value.split(";")) {
      const text = tag.replace(/\s+/g, "");
      const eq = text.indexOf("=");
      if (eq < 1) continue;
      const name = text.slice(0, eq);
      repeated ||= tags.has(name);
      tags.set(name, text.slice(eq + 1));
    }
    if (!repeated) out.push(tags);
  }
  return out;
}

// The values of a property such as header.d, as written.
const values = (words: string[], name: string) =>
  words.filter((w) => w.toLowerCase().startsWith(`${name}=`)).map((w) => w.slice(name.length + 1).replace(/^"(.*)"$/, "$1"));

// A property's value in lower case, only when it appears exactly once.
function property(words: string[], name: string): string | null {
  const found = values(words, name);
  return found.length === 1 && found[0] ? found[0].toLowerCase() : null;
}

// Only the topmost Authentication-Results (or ARC-Authentication-Results) header can come from our
// receiving server; anything below it may have been written by the sender, so it is never read.
// Even that header may echo sender text unescaped, so its passes are cross-checked against the message.
export function readAuthResults(headers: { key: string; value: string }[], trustedId: string): AuthResults {
  const first = headers.find((h) => h.key === "authentication-results" || h.key === "arc-authentication-results");
  if (!first || !trustedId) return UNTRUSTED;
  const tokens = tokenize(first.value);
  if (!tokens) return UNTRUSTED;
  const sections = [...tokens.sections];
  let shifted = 0;
  if (first.key === "arc-authentication-results" && /^i=\d+$/i.test(sections[0]?.join("") ?? "")) {
    sections.shift();
    shifted = 1;
  }
  const [authserv, ...results] = sections;
  if (authserv?.[0]?.toLowerCase() !== trustedId.toLowerCase()) return UNTRUSTED;

  const out: AuthResults = { trusted: true, dkimPass: [], passes: [], spf: null, dmarc: null, dmarcFrom: null };
  let dmarcCount = 0;
  let dmarcIndex = -1;
  const failed = new Set<string>(); // domains with any non-passing DKIM result
  for (const [index, words] of results.entries()) {
    if (/^dkim\b/i.test(words[0] ?? "") && words[0]!.toLowerCase() !== "dkim=pass") {
      for (const w of words) {
        const d = /^header\.d="?([^"]*?)\.?"?$/i.exec(w);
        if (d) failed.add(d[1]!.toLowerCase());
      }
    }
    const m = /^(dkim|spf|dmarc)=([a-z]+)$/i.exec(words[0] ?? "");
    if (!m) continue;
    const method = m[1]!.toLowerCase();
    const result = m[2]!.toLowerCase();
    if (method === "dkim" && result === "pass") {
      const d = property(words, "header.d");
      const host = d ? signingDomain(d) : null;
      if (host) out.dkimPass.push(host);
      // Two header.b would leave the signature unnamed, so such a result names none at all.
      const b = values(words, "header.b");
      out.passes.push({ d: host ?? "", s: b.length > 1 ? null : property(words, "header.s"), b: b[0] || null });
    } else if (method === "spf") {
      out.spf = result;
    } else if (method === "dmarc") {
      dmarcCount++;
      dmarcIndex = shifted + 1 + index; // position among all sections, past i= and the authserv-id
      out.dmarc = result;
      out.dmarcFrom = property(words, "header.from");
    }
  }
  // A server reports DMARC once; a second result means something was injected.
  if (dmarcCount > 1) out.dmarc = out.dmarcFrom = null;
  const signed = new Set(signatures(headers).map((t) => tagDomain(t.get("d") ?? "")));
  out.dkimPass = out.dkimPass.filter((d) => signed.has(d) && !failed.has(d));
  // A comment or quote at or after the DMARC result could be hiding the server's real verdict.
  const hidden = [...tokens.opaque].some((i) => i >= dmarcIndex);
  if (out.dmarcFrom && (hidden || failed.has(out.dmarcFrom))) out.dmarcUnsafe = true;
  return out;
}

// Relaxed alignment, as DMARC's: the same registrable site, so parent, subdomain and sibling signers all count
// (Mailgun signs example.com's mail as mg.example.com). Names under a shared suffix (supabase.co, s3.amazonaws.com
// under amazonaws.com) are sites of their own.
const aligned = (signer: string, from: string) => senderSite(from) === senderSite(signer);

// DMARC vouches for the exact From domain it evaluated.
const dmarcVouches = (a: AuthResults, from: string) => a.dmarc === "pass" && !a.dmarcUnsafe && a.dmarcFrom === from;

// Whether the server's results name the From domain. Necessary for verification, not sufficient: see verifySender.
export function isAligned(a: AuthResults, fromDomain: string | null): boolean {
  if (!a.trusted || !fromDomain) return false;
  const from = fromDomain.toLowerCase();
  return dmarcVouches(a, from) || a.dkimPass.some((d) => aligned(d, from));
}

// The one signature a result was for. None or several: we cannot tell what was signed.
function pinned(pass: DkimPass, all: Signature[]): Signature | null {
  if (!pass.s) return null;
  const found = all.filter(
    (t) => tagDomain(t.get("d") ?? "") === pass.d && t.get("s")?.toLowerCase() === pass.s && (pass.b === null || t.get("b")?.startsWith(pass.b)),
  );
  return found.length === 1 ? found[0]! : null;
}

export interface Delivery {
  fromDomain: string | null;
  headers: Headers;
  headerMalformed: boolean; // see parseEmail: what was signed may not be what we read
  recipient: string; // the inbox's address, in lower case
  receivedAt: Date;
}

export interface Verdict {
  verified: boolean;
  // recipient_unbound: authentic, but not shown to have been sent to this inbox
  reason?: "recipient_unbound" | "header_malformed";
  subjectUnsigned?: true; // verified, but the Subject could have been added by anyone: neither show it nor take from it
}

const UNVERIFIED: Verdict = { verified: false };

// A signed message can be sent again to anyone, so it counts only where its one To header names the inbox.
function addressedTo(m: Delivery): boolean {
  const to = m.headers.filter((h) => h.key === "to");
  return to.length === 1 && addressParser(to[0]!.value, { flatten: true }).some((x) => x.address?.toLowerCase() === m.recipient);
}

// h= names the headers a signature covers.
const signs = (t: Signature, name: string) => (t.get("h") ?? "").toLowerCase().split(":").includes(name);

const BOUND: Verdict = { verified: true };
const UNBOUND: Verdict = { verified: false, reason: "recipient_unbound" };

// Of two, a signature covers one and a reader may show the other. The content headers decide how the body is read.
const SINGLE_HEADERS = ["from", "to", "subject", "date", "content-type", "content-transfer-encoding", "mime-version"];
const repeatsHeader = (headers: Headers) => SINGLE_HEADERS.some((name) => headers.filter((h) => h.key === name).length > 1);

// x= is in seconds. One that can't be read counts as past.
function expired(t: Signature, at: Date): boolean {
  const x = t.get("x");
  return x !== undefined && !(/^\d+$/.test(x) && Number(x) * 1000 >= at.getTime());
}

export function verifySender(a: AuthResults, m: Delivery): Verdict {
  if (m.headerMalformed) return { verified: false, reason: "header_malformed" };
  if (!a.trusted || !m.fromDomain || repeatsHeader(m.headers)) return UNVERIFIED;
  const from = m.fromDomain.toLowerCase();
  // With any DKIM pass, one such signature has to hold up. DMARC stands in only for mail no DKIM signature passed
  // for, so that it rests on SPF.
  if (a.passes.length) {
    const all = signatures(m.headers);
    const usable = a.passes
      .filter((p) => a.dkimPass.includes(p.d) && aligned(p.d, from))
      .map((p) => pinned(p, all))
      .filter((t) => t !== null)
      // With l=, anything may have been added below the signed part of the body.
      .filter((t) => !t.has("l") && !expired(t, m.receivedAt))
      .filter((t) => signs(t, "from"));
    if (!usable.length) return UNVERIFIED;
    const toSigned = usable.filter((t) => signs(t, "to"));
    if (!toSigned.length || !addressedTo(m)) return UNBOUND;
    return toSigned.some((t) => signs(t, "subject")) ? BOUND : { verified: true, subjectUnsigned: true };
  }
  if (!dmarcVouches(a, from)) return UNVERIFIED;
  return addressedTo(m) ? BOUND : UNBOUND;
}
