// Things that are not codes, including "... code" phrases that must not count as evidence. Each is blanked
// before looking for keywords or candidates. They run over untrusted mail: never put two repetitions that
// can match the same character next to each other, and bound or anchor the rest.
const VALUE = String.raw`(?=[A-Za-z-]{0,20}\d)[A-Za-z0-9-]{1,30}`; // a token with a digit in it
const labelled = (label: string, separator = "[ \\t:#]") =>
  new RegExp(String.raw`\b(?:${label})${separator}{0,6}(?:is[ \t:]{1,3})?${VALUE}`, "gi");

export const DECOYS: { name: string; re: RegExp }[] = [
  { name: "url", re: /https?:\/\/\S+/g },
  { name: "link without scheme", re: /(?<![\w.-])(?:[\w-]{1,63}\.){1,5}[a-z]{2,10}\/\S{0,300}/gi }, // links written without a scheme
  { name: "email address", re: /(?<![\w.+-])[\w.+-]{1,64}@[\w.-]{1,255}/g }, // email addresses
  { name: "date", re: /(?<!\d)\d{1,4}([/.-])\d{1,2}\1\d{1,4}(?!\d)/g }, // dates
  { name: "time", re: /(?<!\d)\d{1,2}(:\d{2}){1,2}(?!\d)/g }, // times
  { name: "phone number", re: /(?:\+\d{1,3}[ .-]?)?(?:\(\d{3}\)[ .-]?|(?<!\d)\d{3}[ .-])\d{3}[ .-]?\d{4}(?!\d)/g }, // phone numbers
  { name: "number after call or phone", re: /\b(call|phone|tel|fax)\b[^\d\n]{0,12}\d[\d .()-]{4,20}\d/gi },
  { name: "long grouped number", re: /(?<!\d)\d{3,30}(?:[ -]\d{3,30}){2,20}(?!\d)/g }, // long grouped numbers: tracking, cards
  { name: "price", re: /[$€£¥₹][ \t]?\d[\d,.]{0,20}/g }, // prices
  { name: "number with unit", re: /(?<![\d,.])\d[\d,.]{0,20}[ \t]?(USD|EUR|GBP|CAD|AUD|dollars|points|seconds|minutes|hours|days)\b/gi },
  { name: "decimal", re: /(?<![\d,.])\d+(?:[.,]\d+)+/g }, // decimals and thousands
  // Card endings
  { name: "card ending", re: /\b(?:ending(?:[ \t]{1,3}(?:in|with))?|ends[ \t]{1,3}in|last[ \t]{1,3}(?:4|four)(?:[ \t]{1,3}digits)?)[ \t:#*•]{0,8}\d{4}/gi },
  { name: "card brand and digits", re: /\b(?:visa|mastercard|amex|card)[ \t:#*•·x-]{1,12}\d{4}/gi },
  { name: "masked card", re: /[*•]{2,12}[ \t]{0,3}\d{2,6}/g },
  // Postcodes: US state and ZIP, a ZIP after a place name or ending a line, UK
  { name: "US state and ZIP", re: /\b(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY]) \d{5}(-\d{4})?(?!\d)/g },
  { name: "ZIP after place", re: /(?<=\b(?!(?:Code|Passcode|OTP|PIN|Is|Enter|Use)\b)[A-Z][a-z]{2,20},?[ \t])\d{5}(?:-\d{4})?(?=[ \t]{0,3}(?:[,.]|\r?$))/gm },
  { name: "ZIP after comma", re: /(?<=,[ \t]{0,3})\d{5}(?:-\d{4})?(?=[ \t]{0,3}(?:[,.]|\r?$))/gm },
  { name: "UK postcode", re: /\b[A-Z]{1,2}\d[A-Z\d]? \d[A-Z]{2}\b/g },
  // Street numbers: "1455 Market Street", "500 Howard St"
  { name: "street number", re: /(?<![\w-])\d{1,6}(?=[ \t]{1,3}(?:[A-Z0-9][\w.'-]{0,20}[ \t]{1,3}){0,4}(?:St|Street|Ave|Avenue|Road|Rd|Blvd|Boulevard|Suite|Way|Lane|Ln|Drive|Dr|Parkway|Pkwy|Place|Court|Square|Terrace|Highway)\b)/g },
  // Labelled values
  { name: "labelled record", re: labelled("account|acct|incident|ticket|case|issue|flight(?:[ \\t]{1,3}[A-Z]{2})?|seat|gate|room|pull[ \\t]{1,3}request", "[ \\t#:]") },
  { name: "labelled employee or sort code", re: labelled("employee[ \\t]{1,3}(?:number|no\\.|id)|sort[ \\t-]{0,3}code") },
  { name: "pull request", re: /\bPR[ \t#]{0,3}\d{1,10}/g },
  // No colon here: "verify your order: 482913" introduces a code.
  { name: "labelled order or unit", re: labelled("order|invoice|receipt|suite|ste|apt|unit|floor|box|parcel", "[ \\t#]") },
  { name: "labelled reference", re: labelled("ref|reference|error(?:[ \\t]{1,3}code)?") },
  { name: "labelled promo or postal code", re: labelled("(?:promo|discount|coupon|zip|postal|area)(?:[ \\t-]{0,3}codes?)?") },
  { name: "labelled booking", re: labelled("booking(?:[ \\t]{1,3}(?:confirmation|reference|number|code))?|confirmation[ \\t]{1,3}(?:number|no\\.)") },
  { name: "numbered identifier", re: labelled("(?:order|invoice|receipt|ticket|case|account|transaction|shipment|tracking|customer|member|policy|device|trip|reservation)[ \\t]{0,3}(?:number\\b|no\\.|id\\b|#)") },
  { name: "account or id with colon", re: /\b(?:account|id)[ \t]{0,3}:[ \t]{0,3}[A-Z-]{0,4}\d[A-Z0-9-]{0,30}/gi },
  { name: "upper-case ID", re: /\bID[ \t#]{1,4}\d[\d-]{0,30}/g },
  { name: "numbered steps", re: /\bsteps?[ \t:#]{0,6}\d(?:[ ,]{1,3}\d){0,9}/gi },
  { name: "phrase ending in code", re: /\b(?:zip|postal|promo|discount|coupon|error|area|qr|source|country|dress)[ \t-]{0,3}codes?\b/gi },
  { name: "hash number", re: /(?<!\bcode[ \t:]{0,4})#[ \t]?\d[\d-]{0,30}/gi },
];

// Same length as the input, so candidate positions still index into the original text.
export const maskDecoys = (text: string) => DECOYS.reduce((t, { re }) => t.replace(re, (m) => "~".repeat(m.length)), text);
