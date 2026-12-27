// Verification rests on one specific DKIM signature. Header sets follow the shape Cloudflare writes for Gmail.
import { describe, expect, it } from "vitest";
import { readAuthResults, verifySender } from "../src/inbound/auth-results";

const H = (key: string, value: string) => ({ key, value });
const TO = "x7k2m9qpfa@shellmail.test";
const B = "HvX5bzy6Qm1rT0u+9aL/4Ck2dNfZp8sWqYe3GhJ7VbXc=";

const RECEIVED = new Date("2026-12-25T10:00:00.000Z");
const SECONDS = RECEIVED.getTime() / 1000;

const AR = (results = "dkim=pass header.d=gmail.com header.s=20260707 header.b=HvX5bzy6") =>
  H(
    "authentication-results",
    `mx.test; ${results}; dmarc=pass header.from=gmail.com policy.dmarc=none; spf=pass (mx.test: domain of a@gmail.com designates 209.85.208.41 as permitted sender) smtp.mailfrom=a@gmail.com`,
  );

const tags = (o: Record<string, string | null> = {}) =>
  Object.entries({ v: "1", a: "rsa-sha256", c: "relaxed/relaxed", d: "gmail.com", s: "20260707", t: "1798192800", h: "from:to:subject:date:message-id", bh: "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWG3hSuFU=", b: B, ...o })
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
const SIG = (o?: Record<string, string | null>) => H("dkim-signature", tags(o));

const MESSAGE = [H("from", "A Person <a@gmail.com>"), H("to", `<${TO}>`), H("subject", "Code"), H("date", "Fri, 25 Dec 2026 10:00:00 +0000")];

const judge = (headers: { key: string; value: string }[]) => verifySender(readAuthResults(headers, "mx.test"), { fromDomain: "gmail.com", headers, headerMalformed: false, recipient: TO, receivedAt: RECEIVED });
const verified = (headers: { key: string; value: string }[]) => judge(headers).verified;

describe("signature pinning", () => {
  it("verifies genuine mail", () => {
    expect(verified([AR(), SIG(), ...MESSAGE])).toBe(true);
  });

  it("reads a signature folded inside b= and h=", () => {
    expect(verified([AR(), SIG({ b: "HvX5 bzy6Qm1r\tT0u=", h: "from : to : subject : date" }), ...MESSAGE])).toBe(true);
  });

  it("picks the signature header.b names among several with one selector", () => {
    expect(verified([AR(), SIG({ b: "AAAAAAAAzz==" }), SIG(), ...MESSAGE])).toBe(true);
  });

  it.each([
    ["no signature has the selector", [AR(), SIG({ s: "other" })]],
    ["no signature has the domain", [AR(), SIG({ d: "evil.com" })]],
    ["no signature has the b= prefix", [AR(), SIG({ b: "hvx5bzy6QQQ=" })]],
    ["two signatures match", [AR(), SIG(), SIG()]],
    ["two match and Cloudflare gave no header.b", [AR("dkim=pass header.d=gmail.com header.s=20260707"), SIG(), SIG({ b: "AAAA" })]],
    ["the result has no header.s", [AR("dkim=pass header.d=gmail.com header.b=HvX5bzy6"), SIG()]],
    ["the result has two header.b", [AR("dkim=pass header.d=gmail.com header.s=20260707 header.b=HvX5bzy6 header.b=AAAA"), SIG()]],
    ["the signature repeats a tag", [AR(), H("dkim-signature", `${tags()}; s=20260707`)]],
  ])("is unverified when %s", (_name, headers) => {
    expect(verified([...headers, ...MESSAGE])).toBe(false);
  });

  // DMARC passed through the signature, so its failings are not excused by DMARC.
  it("does not fall back to DMARC when the site's own signature does not qualify", () => {
    const ar = H("authentication-results", "mx.test; dkim=pass header.d=gmail.com header.s=20260707; dmarc=pass header.from=gmail.com");
    expect(verified([ar, SIG({ s: "other" }), ...MESSAGE])).toBe(false);
  });
});

describe("replay binding", () => {
  const to = (...values: string[]) => [...MESSAGE.filter((h) => h.key !== "to"), ...values.map((v) => H("to", v))];

  it.each([`<${TO}>`, TO.toUpperCase(), `"Someone, Else" <other@example.com>, Me <${TO}>`, `list: ${TO};`])("accepts To: %s", (value) => {
    expect(verified([AR(), SIG(), ...to(value)])).toBe(true);
  });

  it("accepts h= naming To in any case", () => {
    expect(verified([AR(), SIG({ h: "From : TO : subject" }), ...MESSAGE])).toBe(true);
  });

  it.each([
    ["h= does not cover To", [AR(), SIG({ h: "from:subject:date" }), ...MESSAGE]],
    ["h= names only a header like To", [AR(), SIG({ h: "from:reply-to:delivered-to:subject" }), ...MESSAGE]],
    ["To names another inbox", [AR(), SIG(), ...to("<other@shellmail.test>")]],
    ["the inbox is only the display name", [AR(), SIG(), ...to(`"${TO}" <other@example.com>`)]],
    ["there is no To", [AR(), SIG(), ...to()]],
  ])("is recipient_unbound when %s", (_name, headers) => {
    expect(judge(headers)).toMatchObject({ verified: false, reason: "recipient_unbound" });
  });

  it("holds mail that only DMARC vouches for to the same recipient", () => {
    const ar = H("authentication-results", "mx.test; spf=pass smtp.mailfrom=a@gmail.com; dmarc=pass header.from=gmail.com");
    expect(verified([ar, ...MESSAGE])).toBe(true);
    expect(judge([ar, ...to("<other@shellmail.test>")])).toMatchObject({ verified: false, reason: "recipient_unbound" });
  });

  it("gives no recipient reason to mail that fails anyway", () => {
    expect(judge([AR(), SIG({ s: "other" }), ...to("<other@shellmail.test>")]).reason).toBeUndefined();
  });
});

describe("body length limit", () => {
  it.each(["0", "120"])("is unverified with l=%s, which leaves body unsigned", (l) => {
    expect(judge([AR(), SIG({ l }), ...MESSAGE])).toEqual({ verified: false });
  });

  it("takes another signature that signs the whole body", () => {
    const second = "dkim=pass header.d=gmail.com header.s=20260707 header.b=HvX5bzy6; dkim=pass header.d=gmail.com header.s=full header.b=ZZZZZZZZ";
    expect(verified([AR(second), SIG({ l: "10" }), SIG({ s: "full", b: "ZZZZZZZZzz" }), ...MESSAGE])).toBe(true);
  });
});

describe("headers the signature must cover", () => {
  it.each(["to:subject:date", "to:subject:resent-from"])("is unverified when h= (%s) leaves out From", (h) => {
    expect(judge([AR(), SIG({ h }), ...MESSAGE])).toEqual({ verified: false });
  });

  it("is unverified with no h=", () => {
    expect(verified([AR(), SIG({ h: null }), ...MESSAGE])).toBe(false);
  });

  it("says when the subject is not covered", () => {
    expect(judge([AR(), SIG({ h: "from:to:date" }), ...MESSAGE])).toEqual({ verified: true, subjectUnsigned: true });
    expect(judge([AR(), SIG({ h: "From:To:SUBJECT" }), ...MESSAGE])).toEqual({ verified: true });
  });
});

describe("repeated headers", () => {
  const spfOnly = H("authentication-results", "mx.test; spf=pass smtp.mailfrom=a@gmail.com; dmarc=pass header.from=gmail.com");

  it.each(["from", "to", "subject", "date", "content-type", "content-transfer-encoding", "mime-version"])("is unverified with two %s headers", (key) => {
    const one = MESSAGE.find((h) => h.key === key) ?? H(key, "1.0");
    const twice = [...MESSAGE.filter((h) => h.key !== key), one, one];
    expect(judge([AR(), SIG(), ...twice])).toEqual({ verified: false });
    expect(judge([spfOnly, ...twice])).toEqual({ verified: false });
  });
});

describe("signature expiry", () => {
  it("verifies before x=, and at it", () => {
    expect(verified([AR(), SIG({ x: String(SECONDS + 3600) }), ...MESSAGE])).toBe(true);
    expect(verified([AR(), SIG({ x: String(SECONDS) }), ...MESSAGE])).toBe(true);
  });

  it.each([String(SECONDS - 1), "", "soon", "-1", "1e12"])("is unverified with x=%s", (x) => {
    expect(judge([AR(), SIG({ x }), ...MESSAGE])).toEqual({ verified: false });
  });
});

describe("DMARC without DKIM", () => {
  const dmarc = (dkim: string) => H("authentication-results", `mx.test; ${dkim}spf=pass smtp.mailfrom=a@gmail.com; dmarc=pass header.from=gmail.com`);

  it("verifies when no DKIM signature passed", () => {
    expect(verified([dmarc("dkim=fail header.d=esp.example header.s=s1; "), ...MESSAGE])).toBe(true);
  });

  // Whoever's signature it is, a passing one means this may be a replay that DMARC is not the check for.
  it.each(["header.d=esp.example header.s=s1", "header.d=co.uk header.s=s1", "header.i=@gmail.com"])("does not stand in when some DKIM signature passed (%s)", (properties) => {
    expect(verified([dmarc(`dkim=pass ${properties}; `), ...MESSAGE])).toBe(false);
  });
});

// Outlook, Hotmail and Microsoft 365 do not sign To, so their mail cannot be bound to a recipient. Strict on
// purpose for now: see docs/follow-ups.md.
describe("Microsoft-shaped signatures", () => {
  it("is recipient_unbound, even addressed to the inbox", () => {
    const from = "a@hotmail.com";
    const headers = [
      H("authentication-results", `mx.test; dkim=pass header.d=hotmail.com header.s=selector1 header.b=HvX5bzy6; dmarc=pass header.from=hotmail.com; spf=pass smtp.mailfrom=${from}`),
      SIG({ d: "hotmail.com", s: "selector1", h: "From:Date:Subject:Message-ID:Content-Type:MIME-Version:X-MS-Exchange-SenderADCheck" }),
      H("from", from),
      H("to", `<${TO}>`),
      H("subject", "Code"),
      H("content-type", "text/plain"),
      H("mime-version", "1.0"),
    ];
    const results = readAuthResults(headers, "mx.test");
    expect(verifySender(results, { fromDomain: "hotmail.com", headers, headerMalformed: false, recipient: TO, receivedAt: RECEIVED })).toEqual({
      verified: false,
      reason: "recipient_unbound",
    });
  });
});
