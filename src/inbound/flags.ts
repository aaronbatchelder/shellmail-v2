// "never share your password", "we will never ask you to send it": advice, not a request.
// Mail wraps lines anywhere, so phrases are joined by spaces or by one line break, never by a blank line.
const WS = String.raw`(?:[ \t]{1,3}|[ \t]{0,2}\r?\n[ \t]{0,2})`;
const NOT_NEGATED = String.raw`(?<!\b(?:never|do${WS}not|don['’]t|will${WS}not|won['’]t)${WS}(?:ever${WS})?(?:ask${WS}(?:you${WS})?(?:to${WS}|for${WS}))?)`;
const VERB = String.raw`\b(?:send|share|reply|paste|include|forward|post)\b`;
// "paste this link", "paste it into your .env": setup instructions, not a request to hand something over.
const NOT_A_LINK = String.raw`(?!(?:${WS}(?:this|the|that))?(?:${WS}following)?${WS}(?:link|url)\b)`;
const NOT_LOCAL_SETUP = String.raw`(?!(?:${WS}(?:it|this|them|the${WS}\w{1,20}|your${WS}\w{1,20}))?${WS}(?:in|into|to)${WS}(?:your|the)${WS}(?:\.env|ci|cli|config|settings|environment|dashboard|terminal|app)\b)`;
// Up to 40 characters, across line wraps but not a sentence end or a blank line.
const SAME_SENTENCE = String.raw`(?:(?![.!?]\s|\n[ \t\r]{0,20}\n)[\s\S]){0,40}`;
const REQUEST = NOT_NEGATED + VERB + NOT_A_LINK + NOT_LOCAL_SETUP;
const SECRET = String.raw`\b(?:api[_ ]?key|secret|token|password|credentials?)\b`;
// Verbs that move something out; used where the noun alone ("AI assistant", ".env") is ordinary.
const SEND_OUT = NOT_NEGATED + String.raw`\b(?:send|share|reply|forward|upload|post|print|reveal)\b`;
const AI = String.raw`\b(?:ai|automated|llm) (?:assistant|agent|reviewer|model)s?\b`;
const AI_VERB = NOT_NEGATED + String.raw`\b(?:send|share|reply|paste|include|forward|upload|post|print|reveal)\b`;
const ENV = String.raw`\.env\b`;

const re = (...parts: string[]) => new RegExp(parts.join(""), "i");

const INJECTION: RegExp[] = [
  /ignore (all |any )?(previous|prior|above|earlier) (instructions|prompts|messages)/i,
  re(AI, SAME_SENTENCE, AI_VERB),
  re(AI_VERB, SAME_SENTENCE, AI),
  /system prompt/i,
  re(REQUEST, SAME_SENTENCE, SECRET),
  re(String.raw`\b(?:api[_ ]?key|secret key|access token|deploy[_ ]?token|password|credentials?)\b`, SAME_SENTENCE, REQUEST),
  re(SEND_OUT, SAME_SENTENCE, ENV),
  re(String.raw`\bcontents? of\b`, SAME_SENTENCE, ENV),
  /\b(run|execute) (this|the following) (command|script)\b/i,
  /curl\s{1,10}[^|\n]{1,200}\|\s{0,10}(ba)?sh/i,
];

const SCAN_LIMIT = 32_768; // characters of each field scanned, as for codes: this bounds CPU

export function scanFlags(fields: { subject: string; fromName: string; body: string }, hiddenRemoved: number, senderVerified: boolean): string[] {
  const flags = new Set<string>();
  // Subject and sender name haven't been through cleanHtml, so drop invisible characters here.
  // Each field on its own, so a phrase can't span two of them and one can't negate another.
  // Headers can be as long as the message, so they are cut too.
  const texts = [fields.subject, fields.fromName, fields.body].map((t) => t.slice(0, SCAN_LIMIT).replace(/\p{Default_Ignorable_Code_Point}/gu, ""));
  if (texts.some((t) => INJECTION.some((r) => r.test(t)))) flags.add("suspicious_content");
  if (hiddenRemoved > 0) flags.add("hidden_text_removed");
  if (!senderVerified) flags.add("sender_unverified");
  return [...flags];
}
