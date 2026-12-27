// Finds verification codes. A candidate is a code only with evidence: a keyword shortly before it, or a
// sentence that states it. A wrong code is worse than none.
//
// Scoring ranks the candidates that have evidence:
// - where it was found: the subject beats the body;
// - how it was introduced: stated outright ("code is X"), or alone on a body line;
// - what it looks like: six digits is the commonest code, then other digits and six-character mixes.
// Only candidates within SCORE_MARGIN of the best are returned, at most MAX_CODES.
import { maskDecoys } from "./decoys";
import { LOCAL_COPULA, LOCAL_KEYWORDS, narrow } from "./keywords";
import { otherMeanings } from "./meanings";

const BODY_LIMIT = 32_768; // characters of the body scanned: codes come early, and this bounds CPU
const MIN_LENGTH = 4;
const MAX_LENGTH = 8;
const MARGIN = 100; // read past a limit so a candidate that crosses it is seen whole, then discarded
const REACH = 25; // how far along its line a keyword reaches; further down, a code needs a line to itself
const LOOK_BEHIND = 250; // furthest keyword considered at all (next-line and after-colon rules)
const STATED_BEFORE_WINDOW = 80; // text before a candidate tested for how it is introduced
const STATED_AFTER_WINDOW = 80; // and after it: "is your ... code" spans up to about this
const BRAND_WINDOW = 30; // text before "code" tested for the word in front of it
const MAX_CODES = 3;
const SCORE_MARGIN = 1;
const SCORE = {
  subject: 5,
  stated: 4,
  ownLine: 2,
  sixDigits: 3,
  allDigits: 1,
  sixMixed: 2, // letters and digits: beats stray numbers
};

// Only words that name a code can qualify a number. "Confirm", "security" or "sign in" appear on mail
// with no code at all. Bare "code" needs a word before it from this list, so that "status code", "tax code"
// or whatever comes next doesn't count unless we allow it.
const SPECIFIC = /\b(?:passcodes?|otp|pin|one[- ]time[ \t]password|verification[ \t-]code)\b/gi;
const CODE_WORD = /\bcodes?\b(?![ \t-](?:review|of conduct))/gi;
const BEFORE_CODE =
  /(?:\b(?:verification|security|log-?in|sign-?in|one-?time|access|confirmation|auth|authentication|two-factor|2fa|mfa|otp|temporary|new|reset|sign-?up|unique|your|the|this|a|enter|use|following|below)|[a-z]['’]s)[ \t\r\n]{1,3}$/i;
// "Steam Guard code", "Microsoft code". A capital that only starts the sentence says nothing.
const BRAND_BEFORE = /[A-Z][A-Za-z0-9]{1,20}[ \t]{1,3}$/;
const SENTENCE_START = /(?:^|[.!?:\n])[ \t\r]{0,3}$/;
// "...even if they say they're from us: 778121": the keyword's sentence ends in a colon, then the code.
const AFTER_COLON = /^[^.!?\n]*:[ \t]{0,3}$/;
// "Use 123-456 to sign in": the number is what the reader is told to use.
const USE_BEFORE = /\b(use|enter|type|input)[ \t]{1,3}$/i;
const USE_AFTER = /^[ \t]{1,3}to[ \t]{1,3}(sign|log|verify|confirm|continue)\b/i;
// "code is X" and "code: X", or the other way round: "X is your Acme code", "X as your code". The keyword
// must also qualify (see keywordEnds): "status code is X" states nothing.
const STATED = /\b(code|otp|passcode|pin)\b[ \t]{0,3}(?:is\b[ \t]{0,3}:?|:)\s{0,4}$/i;
const STATED_AFTER = /^[ \t]{1,3}(?:is|as)[ \t]{1,3}(?:your|the)\b[^.\n]{0,40}?\b(?:code|otp|passcode|pin)\b/i;
const YEAR = /^(19|20)\d{2}$/;
// Six to eight letters and digits: the shape of a generated code, not of a word or a number.
const MIXED = /^(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{6,8}$/i;

// One pass, longest shapes first, so a group is never also read as its parts.
const CANDIDATE_RE = new RegExp(
  [
    // One digit per <td>, so one per line or paragraph: each line holds its digit and nothing else.
    String.raw`(?<![^\n])\d(?:(?:\r?\n){1,2}\d(?![^\r\n])){1,20}`,
    // One digit per <span>: "4 8 2 9 1 3", all on one line.
    String.raw`(?<![\w-])\d(?: \d){1,20}(?![\w-])`,
    // Grouped digits: 482 913, 4829-1337, 48 29 13.
    String.raw`(?<![\w-]|\d )(?:\d{4}[- ]\d{4}|\d{3}[- ]\d{3}|\d{2}[- ]\d{2}[- ]\d{2})(?![\w-]| \d)`,
    // Google and Facebook prefixes. The user types only the digits, so only those are captured.
    String.raw`(?<![\w-])(?:G|FB)-(?<digits>\d{4,8})(?![\w-])`,
    // Dashed letters and digits (KXQ-7R2) stay as shown: sites differ on whether the dash is typed.
    // Or two letters, then a mix (TQ-48KD). Not "BA-2490": letters then a plain number names a flight or model.
    String.raw`(?<![\w-])(?<dashed>(?=[A-Z-]{0,8}\d)(?=[\d-]{0,8}[A-Z])[A-Z0-9]{3,4}-[A-Z0-9]{3,4}|[A-Z]{2}-(?=[A-Z]{0,5}\d)(?=\d{0,5}[A-Z])[A-Z0-9]{4,6})(?![\w-])`,
    String.raw`(?<![\w-])[A-Za-z0-9]{4,8}(?![\w-])`,
  ].join("|"),
  "g",
);

// Where each keyword in `text` ends, in ascending order.
function keywordEnds(text: string): number[] {
  const ends = [...text.matchAll(SPECIFIC)].map((m) => m.index + m[0].length);
  for (const m of text.matchAll(CODE_WORD)) {
    const before = text.slice(Math.max(0, m.index - BRAND_WINDOW), m.index);
    const brand = BRAND_BEFORE.exec(before);
    const counts =
      SENTENCE_START.test(before) ||
      BEFORE_CODE.test(before) ||
      (brand !== null && !SENTENCE_START.test(before.slice(0, brand.index)));
    if (counts) ends.push(m.index + m[0].length);
  }
  for (const re of LOCAL_KEYWORDS) for (const m of text.matchAll(re)) ends.push(m.index + m[0].length);
  return ends.sort((a, b) => a - b);
}

// `gap` runs from a keyword to a candidate on its own line: allow the next two non-blank lines.
const isNearbyLine = (gap: string) => gap.includes("\n") && gap.split("\n").slice(1).filter((line) => line.trim()).length <= 1;

// Does a keyword ending in [at - LOOK_BEHIND, at] reach the candidate at `at`? Binary search for the first
// one, so dense mail doesn't compare every candidate with every keyword.
function keywordReaches(text: string, ends: number[], at: number, ownLine: boolean): boolean {
  let low = 0;
  let high = ends.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ends[mid]! < at - LOOK_BEHIND) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < ends.length && ends[i]! <= at; i++) {
    const gap = text.slice(ends[i], at);
    // The reach never crosses a line break or a sentence end ("? ", "! ", ". ").
    if (gap.length <= REACH && !/[\n?!]|\.\s/.test(gap)) return true;
    if (AFTER_COLON.test(gap) || (ownLine && isNearbyLine(gap))) return true;
  }
  return false;
}

// Does a keyword end later in the sentence that starts at `from`?
function keywordFollows(text: string, ends: number[], from: number): boolean {
  const sentence = text.slice(from, from + STATED_AFTER_WINDOW).split(/[.!?\n]/, 1)[0]!;
  return ends.some((end) => end > from && end <= from + sentence.length);
}

// Subjects are short in real mail; cap them so a huge subject can't burn CPU.
const MAX_SUBJECT_CHARS = 1000;

export function extractCodes(subject: string, body: string): string[] {
  const best = new Map<string, number>(); // value -> score, in order of first appearance
  let subjectHasKeyword = false;
  // Cut as `scan` cuts them.
  const otherMeaning = otherMeanings(subject.slice(0, MAX_SUBJECT_CHARS), body.slice(0, BODY_LIMIT));
  const scan = (input: string, isSubject: boolean) => {
    const limit = isSubject ? MAX_SUBJECT_CHARS : BODY_LIMIT;
    // Composed accents, so keywords match however the mail encodes them; non-breaking and other spaces as spaces.
    const composed = input.slice(0, 2 * (limit + MARGIN)).normalize("NFC").slice(0, limit + MARGIN);
    const text = narrow(composed).replace(/[^\S\r\n]/g, " ");
    const masked = maskDecoys(text);
    const keywords = keywordEnds(masked);
    const keywordAt = new Set(keywords);
    if (isSubject) subjectHasKeyword = keywords.length > 0;
    for (const m of masked.matchAll(CANDIDATE_RE)) {
      const raw = m[0];
      const value = m.groups?.digits ?? m.groups?.dashed ?? raw.replace(/[-\s]/g, "");
      if (!m.groups?.dashed && (value.length < MIN_LENGTH || value.length > MAX_LENGTH)) continue;
      if (!/\d/.test(value)) continue;
      const at = m.index;
      const end = at + raw.length;
      if (end > limit) continue; // part of it is past what we read
      // Short slices only: this runs once per candidate.
      const before = masked.slice(Math.max(0, at - STATED_BEFORE_WINDOW), at);
      const after = masked.slice(end, end + STATED_AFTER_WINDOW);
      const intro = STATED.exec(before);
      const outro = STATED_AFTER.exec(after);
      const stated =
        (intro !== null && keywordAt.has(at - before.length + intro.index + intro[1]!.length)) ||
        (outro !== null && keywordAt.has(end + outro[0].length)) ||
        (LOCAL_COPULA.test(after) && keywordFollows(masked, keywords, end));
      if (YEAR.test(value) && !stated) continue;
      const ownLine = /(^|\n)[ \r]*$/.test(before) && /^[ \r]*(\n|$)/.test(after);
      // Lowercase is usually a word or an identifier, so it needs to be called the code, or to look like one
      // and stand alone on its line.
      if (/[a-z]/.test(value) && !stated && !isSubject && !(ownLine && MIXED.test(value))) continue;
      const qualified =
        stated ||
        keywordReaches(masked, keywords, at, ownLine) ||
        (USE_BEFORE.test(before) && USE_AFTER.test(after)) ||
        (!isSubject && subjectHasKeyword && ownLine);
      if (!qualified || otherMeaning(value, text, at, end)) continue;
      const score =
        (isSubject ? SCORE.subject : 0) +
        (stated ? SCORE.stated : 0) +
        (ownLine && !isSubject ? SCORE.ownLine : 0) +
        (/^\d{6}$/.test(value) ? SCORE.sixDigits : 0) +
        (/^\d+$/.test(value) ? SCORE.allDigits : 0) +
        (/^(?=.*[A-Za-z])[A-Za-z0-9]{6}$/.test(value) ? SCORE.sixMixed : 0);
      best.set(value, Math.max(score, best.get(value) ?? 0));
    }
  };
  scan(subject, true);
  scan(body, false);
  const top = Math.max(...best.values());
  return [...best]
    .filter(([, score]) => score >= top - SCORE_MARGIN)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CODES)
    .map(([value]) => value);
}
