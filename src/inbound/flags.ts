// "never share your password", "we will never ask you to send it": advice, not a request.
const NOT_NEGATED = String.raw`(?<!\b(?:never|do not|don['’]t|will not|won['’]t) (?:ever )?(?:ask (?:you )?(?:to |for ))?)`;
const VERB = String.raw`\b(?:send|share|reply|paste|include|forward|post)\b`;
// "paste this link", "paste it into your .env": setup instructions, not a request to hand something over.
const NOT_A_LINK = String.raw`(?!(?: this| the| that)?(?: following)? (?:link|url)\b)`;
const NOT_LOCAL_SETUP = String.raw`(?!(?: it| this| them| the \w{1,20}| your \w{1,20})? (?:in|into|to) (?:your|the) (?:\.env|ci|cli|config|settings|environment|dashboard|terminal|app)\b)`;
const SAME_SENTENCE = String.raw`(?:(?![.!?]\s)[^\n]){0,40}`;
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

export function scanFlags(fields: { subject: string; fromName: string; body: string }, hiddenRemoved: number, senderVerified: boolean): string[] {
  const flags = new Set<string>();
  // Subject and sender name haven't been through cleanHtml, so drop invisible characters here.
  const all = `${fields.subject}\n${fields.fromName}\n${fields.body}`.replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  if (INJECTION.some((r) => r.test(all))) flags.add("suspicious_content");
  if (hiddenRemoved > 0) flags.add("hidden_text_removed");
  if (!senderVerified) flags.add("sender_unverified");
  return [...flags];
}
