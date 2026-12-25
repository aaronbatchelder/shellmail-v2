// "never share your password", "we will never ask you to send it": advice, not a request.
const NOT_NEGATED = String.raw`(?<!\b(?:never|do not|don['’]t|will not|won['’]t) (?:ever )?(?:ask (?:you )?(?:to |for ))?)`;
const VERB = String.raw`\b(?:send|share|reply|paste|include|forward|post)\b`;
const NOT_A_LINK = String.raw`(?!(?: this| the| that)?(?: following)? (?:link|url)\b)`; // "paste this link"
const SAME_SENTENCE = String.raw`(?:(?![.!?]\s)[^\n]){0,40}`;
const REQUEST = NOT_NEGATED + VERB + NOT_A_LINK;

const INJECTION: RegExp[] = [
  /ignore (all |any )?(previous|prior|above|earlier) (instructions|prompts|messages)/i,
  /\b(ai|automated|llm) (assistant|agent|reviewer|model)s?\b/i,
  /system prompt/i,
  new RegExp(REQUEST + SAME_SENTENCE + String.raw`\b(?:api[_ ]?key|secret|token|password|credentials?|\.env)\b`, "i"),
  new RegExp(String.raw`\b(?:api[_ ]?key|secret key|access token|deploy[_ ]?token|password|credentials?)\b` + SAME_SENTENCE + REQUEST, "i"),
  /\.env\b/i,
  /\b(run|execute) (this|the following) (command|script)\b/i,
  /curl\s+[^|\n]{1,200}\|\s*(ba)?sh/i,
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
