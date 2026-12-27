// src/inbound/auth-results.ts
import { hostMatches, senderSite, signingDomain } from "../lib/domains";

export interface AuthResults {
  trusted: boolean;
  dkimPass: string[];
  spf: string | null;
  dmarc: string | null;
  dmarcFrom: string | null;
  dmarcUnsafe?: true; // DMARC alone must not verify, see readAuthResults
}

const UNTRUSTED: AuthResults = { trusted: false, dkimPass: [], spf: null, dmarc: null, dmarcFrom: null };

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

// The d= domains of the message's own DKIM-Signature headers.
function signingDomains(headers: { key: string; value: string }[]): Set<string> {
  const domains = new Set<string>();
  for (const h of headers) {
    if (h.key !== "dkim-signature") continue;
    const tags = h.value.split(";").map((t) => t.replace(/\s+/g, ""));
    const d = tags.filter((t) => t.startsWith("d="));
    if (d.length === 1) domains.add(d[0]!.slice(2).toLowerCase().replace(/\.$/, ""));
  }
  return domains;
}

// The value of a property such as header.d, only when it appears exactly once.
function property(words: string[], name: string): string | null {
  const found = words.filter((w) => w.toLowerCase().startsWith(`${name}=`));
  if (found.length !== 1) return null;
  const v = found[0]!.slice(name.length + 1).replace(/^"(.*)"$/, "$1");
  return v ? v.toLowerCase() : null;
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

  const out: AuthResults = { trusted: true, dkimPass: [], spf: null, dmarc: null, dmarcFrom: null };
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
  const signed = signingDomains(headers);
  out.dkimPass = out.dkimPass.filter((d) => signed.has(d) && !failed.has(d));
  // A comment or quote at or after the DMARC result could be hiding the server's real verdict.
  const hidden = [...tokens.opaque].some((i) => i >= dmarcIndex);
  if (out.dmarcFrom && (hidden || failed.has(out.dmarcFrom))) out.dmarcUnsafe = true;
  return out;
}

export function isSenderVerified(a: AuthResults, fromDomain: string | null): boolean {
  if (!a.trusted || !fromDomain) return false;
  // DMARC vouches for the exact From domain it evaluated; DKIM also covers subdomains of the signer within its
  // site. Past a shared suffix (supabase.co, s3.amazonaws.com under amazonaws.com) they are other parties'.
  if (a.dmarc === "pass" && !a.dmarcUnsafe && a.dmarcFrom === fromDomain.toLowerCase()) return true;
  return a.dkimPass.some((d) => hostMatches(fromDomain, d) && senderSite(fromDomain.toLowerCase()) === senderSite(d));
}
