// Mail a real site sends that the agent must not act on, even though its sender is genuine: approving a new
// device or sign-in, granting an app access to an account, or confirming a password or email change. Opening
// such a link, or typing its code, can let someone else into an account. These are held for the owner: their
// codes and links are never handed to the agent.
//
// Ordinary signup mail is not held: "verify your email", "confirm your account" or a plain "your code is
// 123456". A magic sign-in link or login code is "sign_in": held unless it is the first mail the inbox ever got
// from that site, since a fresh address has no account yet for anyone else to sign in to
// (src/inbound/handler.ts). The rules are deterministic phrases; when in doubt they hold. Limits are in
// docs/follow-ups.md.

export type HoldReason = "new_sign_in" | "access_grant" | "account_change" | "sign_in";

const SCAN_LIMIT = 32_768; // characters of the body read, as for codes and flags
// Between words: spaces, line breaks (plain-text mail wraps anywhere) and every kind of hyphen.
const SEP = String.raw`[\s\-\u2010-\u2015]`;
const S = `${SEP}{1,3}`;
const re = (source: string) => new RegExp(source.replaceAll(" ", S), "i");

const SIGN_IN = String.raw`(?:sign(?:ed|ing)?${SEP}{0,3}(?:in|on)|log(?:ged|ging)?${SEP}{0,3}in|login)`;
const TWO_FACTOR = String.raw`(?:two factor|2fa|mfa|multi factor)(?: authentication)?`;

// Each rule list is read in the subject and the body. SUBJECT_ONLY rules are read only in the subject, where a
// phrase names what the whole email is for.
const RULES: [HoldReason, RegExp[], RegExp[]][] = [
  [
    "new_sign_in",
    [
      re(String.raw`\b(?:from|using|via) (?:a |an )?new (?:device|browser|computer|phone|location)\b`),
      re(String.raw`\bon a new (?:device|browser|computer)\b`),
      re(String.raw`\bnew (?:device|browser|computer) (?:${SIGN_IN}|detected|verification|alert)`),
      re(String.raw`\b(?:new|unusual|unrecogni[sz]ed|suspicious|unexpected) ${SIGN_IN}s?\b`),
      re(String.raw`\b(?:unusual|suspicious) (?:account )?activity\b`),
      re(String.raw`\b${SIGN_IN} (?:attempts?|alerts?)\b`),
      re(String.raw`\b(?:was|is) (?:this|that|it) you\b`),
      re(String.raw`\bverify it['’]?s (?:really )?you\b`),
      re(String.raw`\b(?:critical )?security alert\b`),
      re(String.raw`\b(?:someone|somebody) (?:may )?(?:is |has )?(?:trying|tried|attempted|attempting|signed|logged) (?:to )?(?:sign|log)`),
      re(String.raw`\b(?:verify|confirm|approve|authori[sz]e) (?:your |this |the |a |new )?(?:device|browser|computer|${SIGN_IN}(?: request)?)\b`),
      re(String.raw`\bdevice verification\b`),
      re(String.raw`\b(?:did not|didn['’]?t|don['’]?t|do not|couldn['’]?t|could not) recogni[sz]e (?:your|this|the) (?:device|browser|computer|location)\b`),
      re(String.raw`\bunrecogni[sz]ed (?:device|browser|computer|location)\b`),
    ],
    [],
  ],
  [
    "access_grant",
    [
      re(String.raw`\bauthori[sz]e (?:the |this |an? |your )?(?:app|application|integration|access|connection|client|request)s?\b`),
      re(String.raw`\bauthori[sz]ation request\b`),
      re(String.raw`\b(?:wants|would like|is requesting|has requested|requested|requests) (?:to )?(?:access|permission)\b`),
      re(String.raw`\b(?:access|permission) (?:to your (?:account|data) )?requests?\b`),
      re(String.raw`\bgrant(?:ing|ed)? (?:it |them |this app )?(?:access|permissions?)\b`),
      re(String.raw`\b(?:third party|connected|oauth) (?:app|application)s?\b`),
      re(String.raw`\boauth (?:consent|authori[sz]ation|request|grant)\b`),
      re(String.raw`\bdevice (?:code|login|activation)\b`),
      re(String.raw`\bapprove (?:the |this )?(?:request|access|app|application|connection)\b`),
    ],
    [],
  ],
  [
    "account_change",
    [
      re(String.raw`\bpass(?:word|code|phrase) (?:(?:was|has been|is being) )?(?:reset|change|changed|recovery|update|updated|assistance)\b`),
      re(String.raw`\b(?:reset|change|recover|update) (?:your |the |my )?pass(?:word|phrase)\b`),
      re(String.raw`\be-?mail(?: address)? (?:(?:was|has been|is being) )?(?:change|changed|update|updated)\b`),
      re(String.raw`\b(?:chang(?:e|ed|ing)|updat(?:e|ed|ing)) (?:of )?(?:your |the )?(?:primary |login |account )?e-?mail(?: address)?\b(?! preferences| settings)`),
      re(String.raw`\bnew e-?mail address\b`),
      re(String.raw`\b(?:recovery|backup) (?:e-?mail|phone|codes?)\b`),
      re(String.raw`\baccount recovery\b`),
      re(String.raw`\bverify (?:your |my )?identity\b`),
      re(String.raw`\b(?:disable|disabled|turn off|turned off|remove|removed|reset) (?:your )?${TWO_FACTOR}\b`),
      re(String.raw`\b${TWO_FACTOR} (?:(?:has been|was|is|been) )?(?:disabled|turned off|removed|reset)\b`),
    ],
    [re(String.raw`\bsecurity code\b`)],
  ],
];

// What an email to someone signing up says. When it does, a security phrase that is only in the body (a footer
// like "change your password in settings") does not hold it; one in the subject still does.
const SIGNUP = re(
  String.raw`\bsign(?:ing|ed)?${SEP}{0,3}up\b|\bcreat(?:e|ing) (?:your |an |a new )?account\b|\bfinish (?:creating|setting up|signing up)\b` +
    String.raw`|\bconfirm your (?:account|registration|e-?mail(?: address)?)\b|\bverify your (?:e-?mail|account)\b|\bwelcome\b(?! back)` +
    String.raw`|\bthanks for (?:signing|joining|registering)\b`,
);

// Signing in to an account by email: a magic link or a login code.
const SIGN_IN_MAIL: RegExp[] = [
  re(String.raw`\bmagic (?:${SIGN_IN} )?link\b`),
  re(String.raw`\b${SIGN_IN} (?:link|code|url|button)s?\b`),
  re(String.raw`\b(?:sign|log)${SEP}{0,3}in to\b`),
  re(String.raw`\bto (?:sign|log)${SEP}{0,3}in\b`),
  re(String.raw`\bsigned in\b`),
  re(String.raw`\byour ${SIGN_IN}\b`),
  re(String.raw`\bcomplete (?:your |the )?(?:sign|log)`),
];

// The same kinds of request, as said by a link's path: OAuth consent, device login, password reset, email change.
const LINK_RULES: [HoldReason, RegExp][] = [
  ["access_grant", /\/(?:oauth2?|authori[sz]e|consent|grant|device(?:login|auth)?|approve)(?:[/?#._-]|$)/i],
  ["account_change", /reset[-_]?password|password[-_]?(?:reset|change)|change[-_]?(?:e-?mail|password)|e-?mail[-_]?change/i],
];

/** Why this mail must be held for the owner, or null. "sign_in" is decided by the caller (see above). */
export function holdReason(mail: { subject: string | null; text: string; links: string[] }): HoldReason | null {
  const [subject, body] = [mail.subject ?? "", mail.text.slice(0, SCAN_LIMIT)].map((t) => t.replace(/\p{Default_Ignorable_Code_Point}/gu, ""));
  for (const [reason, rules, subjectOnly] of RULES) {
    if ([...rules, ...subjectOnly].some((r) => r.test(subject))) return reason;
  }
  const signup = SIGNUP.test(subject) || SIGNUP.test(body);
  for (const [reason, rules] of RULES) {
    // Access grants are never signup mail; the other two are often mentioned in a signup email's footer.
    if ((reason === "access_grant" || !signup) && rules.some((r) => r.test(body))) return reason;
  }
  for (const link of mail.links) {
    const path = URL.parse(link)?.pathname ?? "";
    for (const [reason, rule] of LINK_RULES) if (rule.test(path)) return reason;
  }
  return [subject, body].some((t) => SIGN_IN_MAIL.some((r) => r.test(t))) ? "sign_in" : null;
}
