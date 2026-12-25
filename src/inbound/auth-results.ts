// src/inbound/auth-results.ts
import { hostMatches } from "../lib/domains";

export interface AuthResults {
  trusted: boolean;
  dkimPass: string[];
  spf: string | null;
  dmarc: string | null;
  dmarcFrom: string | null;
}

const UNTRUSTED: AuthResults = { trusted: false, dkimPass: [], spf: null, dmarc: null, dmarcFrom: null };

// Splits a header value into ";" sections of words. Comments are dropped and a quoted string stays
// part of its word, because both can carry sender-chosen text (e.g. smtp.mailfrom="a; dkim=pass"@x).
// Returns null when a quote or comment never closes.
function tokenize(value: string): string[][] | null {
  const sections: string[][] = [[]];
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
    } else if (c === "(") {
      endWord();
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
  return sections;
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
export function readAuthResults(headers: { key: string; value: string }[], trustedId: string): AuthResults {
  const first = headers.find((h) => h.key === "authentication-results" || h.key === "arc-authentication-results");
  if (!first || !trustedId) return UNTRUSTED;
  const sections = tokenize(first.value);
  if (!sections) return UNTRUSTED;
  if (first.key === "arc-authentication-results" && /^i=\d+$/i.test(sections[0]?.join("") ?? "")) sections.shift();
  const [authserv, ...results] = sections;
  if (authserv?.[0]?.toLowerCase() !== trustedId.toLowerCase()) return UNTRUSTED;

  const out: AuthResults = { trusted: true, dkimPass: [], spf: null, dmarc: null, dmarcFrom: null };
  let dmarcCount = 0;
  for (const words of results) {
    const m = /^(dkim|spf|dmarc)=([a-z]+)$/i.exec(words[0] ?? "");
    if (!m) continue;
    const method = m[1]!.toLowerCase();
    const result = m[2]!.toLowerCase();
    if (method === "dkim" && result === "pass") {
      const d = property(words, "header.d");
      if (d) out.dkimPass.push(d);
    } else if (method === "spf") {
      out.spf = result;
    } else if (method === "dmarc") {
      dmarcCount++;
      out.dmarc = result;
      out.dmarcFrom = property(words, "header.from");
    }
  }
  // A server reports DMARC once; a second result means something was injected.
  if (dmarcCount > 1) out.dmarc = out.dmarcFrom = null;
  return out;
}

export function isSenderVerified(a: AuthResults, fromDomain: string | null): boolean {
  if (!a.trusted || !fromDomain) return false;
  // DMARC vouches for the exact From domain it evaluated; DKIM also covers subdomains of the signer.
  if (a.dmarc === "pass" && a.dmarcFrom === fromDomain.toLowerCase()) return true;
  return a.dkimPass.some((d) => hostMatches(fromDomain, d));
}
