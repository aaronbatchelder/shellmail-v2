// "Code" means many things. These are not sign-in codes.
import { describe, expect, it } from "vitest";
import { extractCodes } from "../src/inbound/extract";
import { CUES } from "../src/inbound/meanings";

const NOTHING: [string, string, string][] = [
  ["promo", "A treat for you", "Use code FALL30 at checkout to take 30% off."],
  ["promo with a later cue", "Weekend deals", "Your code:\n\nBIKE15\n\nRedeem it before Sunday."],
  ["promo subject", "Your 40% off code is inside", "Your code is QRT4821."],
  ["promo word-and-number", "Big sale", "Enter code WINTER40 when you pay.\nHundreds of items.\nThis week only.\nSee the shop for details and terms. Thank you for being with us for another year of it, and for all your support. Discount applies to full-price items."],
  ["hotel room", "Your stay at Harbour Inn", "Check-in is from 3pm. Your code: ROOM2317"],
  ["suite", "Visitor details", "Your code\n\nSUITE410"],
  ["booking reference", "Your flight is booked", "Booking reference: LM4T9W\nPassenger: J. Doe"],
  ["confirmation code on travel mail", "Your reservation is confirmed", "Your confirmation code is HJ3K8P. Check-in opens 24 hours before departure."],
  ["confirmation code on its own line", "Your confirmation code", "Thanks for flying with us.\n\nHJ3K8P\n\nManage your booking online."],
  ["digits on travel mail", "Hotel booking", "Your confirmation code: 58213097"],
  ["record locator", "Itinerary", "Record locator (your code): PQ7R2M"],
  ["PNR", "Trip update", "PNR code: 8KD2LM"],
  ["gift card", "You received a gift card", "Your code: 7Q2M9XKD\nPIN: 4821"],
  ["gift card in the body", "A present from Sam", "Here is your e-gift card.\nCard code: 93817264\nPIN: 5093"],
  ["video meeting", "Invitation: weekly sync", "Join Zoom Meeting\nhttps://zoom.us/j/1234567890\nMeeting ID: 812 3456 7890\nPasscode: 604218"],
  ["meeting passcode, mixed", "Planning call", "Join the meeting here.\nPasscode: a8Kd3q"],
  ["dial-in", "Board call", "Dial-in details below. Access code: 773 102. PIN: 4410"],
];

const STILL: [string, string, string, string][] = [
  ["verification mail with an offer in the footer", "Your verification code", "Your verification code is 482913.\n\nGet 20% off your first order.", "482913"],
  ["gift shop sign-in", "Sign-in code", "Your sign-in code is 482913. Shop gift cards any time.", "482913"],
  ["offer far below the code", "Your code", `Your code is 482913.\n${"Thanks for reading our note. ".repeat(20)}\nDiscount days are coming.`, "482913"],
  ["travel account verification", "Verify your email", "Your verification code is 482913. Use it to manage your booking.", "482913"],
  ["travel sign-in", "Your login code", "Enter 482913 to log in. Code: 482913. Your flight and hotel deals await.", "482913"],
  ["verification subject, offer beside the code", "Your verification code", "482913\n\nGet 20% off today.", "482913"],
  ["zoom account verification", "Zoom verification code", "Your Zoom verification code is 482913", "482913"],
  ["confirmation code away from travel", "Your confirmation code", "Your confirmation code is 482913", "482913"],
  ["a code shaped like a room, called the verification code", "Sign in", "Your verification code is ROOM12", "ROOM12"],
];

describe("other meanings of 'code'", () => {
  it.each(NOTHING)("takes nothing from %s", (_name, subject, body) => {
    expect(extractCodes(subject, body)).toEqual([]);
  });

  it.each(STILL)("still reads the code in %s", (_name, subject, body, code) => {
    expect(extractCodes(subject, body)).toEqual([code]);
  });

  it.each([
    ["offer words", "25% off code 4821 ".repeat(116_509)],
    ["digit runs before a percent sign", `${"1".repeat(2_097_152)} code`],
    ["spaces in join meeting", `join${" ".repeat(2_097_152)}meeting`],
    ["booking words", "booking confirmation ".repeat(99_865)],
    ["gift", "gift ".repeat(419_430)],
  ])("handles 2 MB quickly: %s", (_name, text) => {
    const start = Date.now();
    for (const re of Object.values(CUES)) re.test(text);
    extractCodes(text, text);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
