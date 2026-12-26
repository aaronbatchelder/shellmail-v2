// Verification rests on one specific DKIM signature. Header sets follow the shape Cloudflare writes for Gmail.
import { describe, expect, it } from "vitest";
import { readAuthResults, verifySender } from "../src/inbound/auth-results";

const H = (key: string, value: string) => ({ key, value });
const TO = "x7k2m9qpfa@shellmail.test";
const B = "HvX5bzy6Qm1rT0u+9aL/4Ck2dNfZp8sWqYe3GhJ7VbXc=";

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

const judge = (headers: { key: string; value: string }[]) => verifySender(readAuthResults(headers, "mx.test"), { fromDomain: "gmail.com", headers });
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
