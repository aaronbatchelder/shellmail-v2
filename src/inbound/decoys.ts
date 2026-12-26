// Things that are not codes, including "... code" phrases that must not count as evidence. Each is blanked
// before looking for keywords or candidates. They run over untrusted mail: never put two repetitions that
// can match the same character next to each other, and bound or anchor the rest.
const VALUE = String.raw`(?=[A-Za-z-]{0,20}\d)[A-Za-z0-9-]{1,30}`; // a token with a digit in it
// A label is a word of its own: "ROOM12" or "PR1234" is one token, maybe the code, not a label and a value.
const BOUNDARY = String.raw`(?!(?<=[A-Za-z])[A-Za-z0-9])`;
const labelled = (label: string, separator = "[ \\t:#]") =>
  new RegExp(String.raw`\b(?:${label})${BOUNDARY}${separator}{0,6}(?:is[ \t:]{1,3})?${VALUE}`, "gi");

// Y-M-D, D-M-Y or M-D-Y with a month and day that exist. "48-29-13" is not a date, and may be a code.
function isDate(match: string): boolean {
  const parts = match.split(/[/.-]/);
  const [a, b, c] = parts.map(Number) as [number, number, number];
  const real = (month: number, day: number) => month >= 1 && month <= 12 && day >= 1 && day <= 31;
  return parts[0]!.length === 4 ? real(b, c) : real(a, b) || real(b, a);
}

// "code is 12-12-12" says what the number is, whatever it looks like.
const TWO_TWO_TWO = /^\d{2}-\d{2}-\d{2}$/;
const STATES_A_CODE = /\bcode[ \t]{0,3}(?:is\b[ \t]{0,3}:?|:)[ \t\r\n]{0,4}$/i;
const STATEMENT_WINDOW = 20;
const isDateNotStatedCode = (match: string, text: string, at: number) =>
  isDate(match) && !(TWO_TWO_TWO.test(match) && STATES_A_CODE.test(text.slice(Math.max(0, at - STATEMENT_WINDOW), at)));

// `only` narrows a rule to the matches it accepts.
const DECOYS: { re: RegExp; only?: (match: string, text: string, at: number) => boolean }[] = [
  // URLs
  { re: /https?:\/\/\S+/g },
  // Links written without a scheme
  { re: /(?<![\w.-])(?:[\w-]{1,63}\.){1,5}[a-z]{2,10}\/\S{0,300}/gi },
  // Email addresses
  { re: /(?<![\w.+-])[\w.+-]{1,64}@[\w.-]{1,255}/g },
  // Dates
  { re: /(?<!\d)\d{1,4}([/.-])\d{1,2}\1\d{1,4}(?!\d)/g, only: isDateNotStatedCode },
  // Times
  { re: /(?<!\d)\d{1,2}(:\d{2}){1,2}(?!\d)/g },
  // Phone numbers
  { re: /(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|(?<!\d)\d{3}[ .-])\d{3}[ .-]?\d{4}(?!\d)/g },
  // Number after call or phone
  { re: /\b(call|phone|tel|fax)\b[^\d\n]{0,12}\d[\d .()-]{4,20}\d/gi },
  // Long grouped numbers: tracking, cards
  { re: /(?<!\d)\d{3,30}(?:[ -]\d{3,30}){2,20}(?!\d)/g },
  // Prices
  { re: /[$€£¥₹][ \t]?\d[\d,.]{0,20}/g },
  // Number with unit
  { re: /(?<![\d,.])\d[\d,.]{0,20}[ \t]?(USD|EUR|GBP|CAD|AUD|dollars|points|seconds|minutes|hours|days)\b/gi },
  // Decimals and thousands
  { re: /(?<![\d,.])\d+(?:[.,]\d+)+/g },
  // Card endings
  { re: /\b(?:ending(?:[ \t]{1,3}(?:in|with))?|ends[ \t]{1,3}in|last[ \t]{1,3}(?:4|four)(?:[ \t]{1,3}digits)?)[ \t:#*•]{0,8}\d{4}/gi },
  // Card brand and digits
  { re: /\b(?:visa|mastercard|amex|card)[ \t:#*•·x-]{1,12}\d{4}/gi },
  // Masked card
  { re: /[*•]{2,12}[ \t]{0,3}\d{2,6}/g },
  // Postcodes: US state and ZIP, a ZIP after a place name or ending a line, UK
  { re: /\b(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY]) \d{5}(-\d{4})?(?!\d)/g },
  // ZIP after place
  { re: /(?<=\b(?!(?:Code|Passcode|OTP|PIN|Is|Enter|Use)\b)[A-Z][a-z]{2,20},?[ \t])\d{5}(?:-\d{4})?(?=[ \t]{0,3}(?:[,.]|\r?$))/gm },
  // ZIP after comma
  { re: /(?<=,[ \t]{0,3})\d{5}(?:-\d{4})?(?=[ \t]{0,3}(?:[,.]|\r?$))/gm },
  // UK postcode
  { re: /\b[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2}\b/g },
  // Street numbers: "1455 Market Street", "500 Howard St"
  { re: /(?<![\w-])\d{1,6}(?=[ \t]{1,3}(?:[A-Z0-9][\w.'-]{0,20}[ \t]{1,3}){0,4}(?:St|Street|Ave|Avenue|Road|Rd|Blvd|Boulevard|Suite|Way|Lane|Ln|Drive|Dr|Parkway|Pkwy|Place|Court|Square|Terrace|Highway)\b)/g },
  // Labelled values
  { re: labelled("account|acct|incident|ticket|case|issue|flight(?:[ \\t]{1,3}[A-Z]{2})?|seat|gate|room|pull[ \\t]{1,3}request", "[ \\t#:]") },
  // Labelled employee or sort code
  { re: labelled("employee[ \\t]{1,3}(?:number|no\\.|id)|sort[ \\t-]{0,3}code") },
  // Pull request
  { re: /\bPR(?![A-Za-z0-9])[ \t#]{0,3}\d{1,10}/g },
  // Orders and units. No colon here: "verify your order: 482913" introduces a code.
  { re: labelled("order|invoice|receipt|suite|ste|apt|unit|floor|box|parcel", "[ \\t#]") },
  // Labelled reference
  { re: labelled("ref|reference|error(?:[ \\t]{1,3}code)?") },
  // Labelled promo or postal code
  { re: labelled("(?:promo|discount|coupon|zip|postal|area)(?:[ \\t-]{0,3}codes?)?") },
  // Labelled booking
  { re: labelled("booking(?:[ \\t]{1,3}(?:confirmation|reference|number|code))?|confirmation[ \\t]{1,3}(?:number|no\\.)") },
  // Numbered identifier
  { re: labelled("(?:order|invoice|receipt|ticket|case|account|transaction|shipment|tracking|customer|member|policy|device|trip|reservation)[ \\t]{0,3}(?:number\\b|no\\.|id\\b|#)") },
  // Account or id with colon
  { re: /\b(?:account|id)[ \t]{0,3}:[ \t]{0,3}[A-Z-]{0,4}\d[A-Z0-9-]{0,30}/gi },
  // Upper-case ID
  { re: /\bID[ \t#]{1,4}\d[\d-]{0,30}/g },
  // Numbered steps
  { re: /\bsteps?(?![A-Za-z0-9])[ \t:#]{0,6}\d(?:[ ,]{1,3}\d){0,9}/gi },
  // Phrase ending in code
  { re: /\b(?:zip|postal|promo|discount|coupon|error|area|qr|source|country|dress|status|response|exit|return|http|tax|reason|product|item)[ \t-]{0,3}codes?\b/gi },
  // Hash number
  { re: /(?<!\bcode[ \t:]{0,4})#[ \t]?\d[\d-]{0,30}/gi },
];

// Same length as the input, so candidate positions still index into the original text.
export const maskDecoys = (text: string) =>
  DECOYS.reduce(
    (t, { re, only }) =>
      // With no groups asked for, the last two arguments are the offset and the whole string.
      t.replace(re, (m: string, ...rest: unknown[]) =>
        only && !only(m, rest[rest.length - 1] as string, rest[rest.length - 2] as number) ? m : "~".repeat(m.length),
      ),
    text,
  );
