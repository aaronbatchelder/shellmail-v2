// "Code" also names discounts, bookings, gift cards, rooms and meeting passwords. None of those signs anyone
// in, and a wrong code is worse than none.
export const CUES = {
  // Words that only a sign-in or verification mail uses. Near a candidate, they outweigh the cues below.
  verify: /verification|verify (?:your|it|this)|one[- ]time|two[- ]factor|2fa|authenticat|(?:sign|log)[- ]?in code|(?:sign|log)[- ]in to|to (?:sign|log)[- ]?in\b/i,
  // An offer or a gift card.
  offer: /(?<!\d)\d{1,2} ?% off|\b(?:discount|promo|promotion|promotional|coupon|voucher|redeem|free shipping|e-?gift|gift[ -]?cards?)\b/i,
  travel: /\b(?:flights?|boarding|itinerary|airline|passengers?|check-?in|hotel|reservation|booking|departure)\b/i,
  booking: /\b(?:booking|reservation|confirmation) (?:reference|code|number)\b|\bbooking ref\b/i,
  locator: /\brecord locator\b|\bPNR\b/i,
  meeting: /\bmeeting id\b|\bzoom meeting\b|\bjoin (?:the |this |a |your )?(?:zoom |teams )?meeting\b|zoom\.us\/j|meet\.google\.com|\bteams meeting\b|\bwebex\b|\bdial[- ]in\b/i,
};
const PASSWORD_LABEL = /\b(?:passcode|password|meeting id|access code|pin)\b/i;
const ROOM_SHAPE = /^(?:ROOM|RM|SUITE|STE|APT|UNIT|SEAT|GATE|FLOOR|BLDG)\d+$/i;
const PROMO_SHAPE = /^[A-Z]{3,}\d{1,4}$/; // SAVE20, WINTER40

const BEFORE = 150; // how far around a candidate its context is read
const AFTER = 80;

/**
 * Reads the mail once, then answers for each candidate: is `value`, at [at, end) of `text`, one of these
 * other kinds of code?
 */
export function otherMeanings(subject: string, body: string) {
  const mail = `${subject}\n${body}`;
  const has = (cue: RegExp) => cue.test(mail);
  const verifying = CUES.verify.test(subject);
  const offer = has(CUES.offer);
  const offerSubject = CUES.offer.test(subject);
  const booked = has(CUES.booking) && has(CUES.travel);
  const meeting = has(CUES.meeting);

  return (value: string, text: string, at: number, end: number): boolean => {
    const near = text.slice(Math.max(0, at - BEFORE), end + AFTER);
    if (verifying || CUES.verify.test(near)) return false;
    const before = text.slice(Math.max(0, at - AFTER), at);
    if (ROOM_SHAPE.test(value)) return true;
    if (offer && (offerSubject || PROMO_SHAPE.test(value) || CUES.offer.test(near))) return true;
    if (CUES.locator.test(before)) return true;
    // A record locator mixes letters in; a numeric reference sits next to its label.
    if (booked && (/[A-Za-z]/.test(value) || CUES.booking.test(before))) return true;
    return meeting && PASSWORD_LABEL.test(before);
  };
}
