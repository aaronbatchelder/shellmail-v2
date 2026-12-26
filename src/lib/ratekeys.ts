// src/lib/ratekeys.ts — what a rate limit counts. Keys only: nothing here is stored as the user's data.

const GMAIL = ["gmail.com", "googlemail.com"];

// One person's addresses share a bucket: every domain drops a +tag, and Gmail also ignores dots and
// treats googlemail.com as gmail.com. Takes an already-lowercased, valid address.
export function rateIdentity(email: string): string {
  const at = email.lastIndexOf("@");
  let local = email.slice(0, at);
  let domain = email.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus >= 0) local = local.slice(0, plus);
  if (GMAIL.includes(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}
