import { describe, expect, it } from "vitest";
import { readAuthResults, verifySender, type AuthResults } from "../src/inbound/auth-results";
import { parseEmail } from "../src/inbound/parse";
import { domainOf } from "../src/lib/domains";
import { dkimSignature, pass, rawEmail } from "./helpers";

const H = (key: string, value: string) => ({ key, value });
const SIG = (domain: string) => H("dkim-signature", dkimSignature(domain));
const AR = (value: string, signers = ["acme.com"]) => [H("authentication-results", value), ...signers.map(SIG)];
const parse = (raw: string) => parseEmail(new TextEncoder().encode(raw).buffer as ArrayBuffer);

// The whole path: raw bytes -> parsed headers and From -> verdict.
async function verdict(raw: string): Promise<boolean> {
  const p = await parse(raw);
  return verifySender(readAuthResults(p.headers, "mx.test"), { fromDomain: domainOf(p.fromAddress), headers: p.headers, headerMalformed: p.headerMalformed, recipient: "x@shellmail.test", receivedAt: new Date() }).verified;
}
const mail = (auth: string | undefined, from = "no-reply@acme.com", extraHeaders?: string[], dkim?: string[]) =>
  rawEmail({ from, to: "x@shellmail.test", subject: "Verify", text: "hi", auth, extraHeaders, dkim });

describe("readAuthResults", () => {
  it("reads the topmost trusted header", () => {
    const a = readAuthResults(AR("mx.test; dkim=pass header.d=acme.com header.s=s1; spf=pass; dmarc=pass header.from=acme.com"), "mx.test");
    expect(a).toEqual({ trusted: true, dkimPass: ["acme.com"], passes: [{ d: "acme.com", s: "s1", b: null }], spf: "pass", dmarc: "pass", dmarcFrom: "acme.com" });
  });

  it("ignores headers from other servers", () => {
    expect(readAuthResults(AR("evil.example; dkim=pass header.d=acme.com header.s=s1"), "mx.test").trusted).toBe(false);
  });

  it("ignores attacker headers below the trusted one", () => {
    const a = readAuthResults(
      [
        H("authentication-results", "mx.test; dkim=fail header.d=acme.com; dmarc=fail header.from=acme.com"),
        H("authentication-results", "mx.test; dkim=pass header.d=acme.com header.s=s1; dmarc=pass header.from=acme.com"),
        SIG("acme.com"),
      ],
      "mx.test",
    );
    expect(a.dkimPass).toEqual([]);
    expect(a.dmarc).toBe("fail");
  });

  it("never looks past the first header, even when that one is from another server", () => {
    for (const first of ["authentication-results", "arc-authentication-results"]) {
      const a = readAuthResults(
        [H(first, "i=1; other.example; dkim=none"), H("authentication-results", pass("acme.com")), SIG("acme.com")],
        "mx.test",
      );
      expect(a).toEqual({ trusted: false, dkimPass: [], passes: [], spf: null, dmarc: null, dmarcFrom: null });
    }
  });

  it("reads ARC authentication results", () => {
    const a = readAuthResults([H("arc-authentication-results", "i=1; mx.test; dkim=pass header.d=acme.com header.s=s1"), SIG("acme.com")], "mx.test");
    expect(a.dkimPass).toEqual(["acme.com"]);
  });

  it("matches the authserv-id case-insensitively, with an optional version", () => {
    expect(readAuthResults(AR("MX.Test 1; dkim=pass header.d=ACME.com header.s=s1"), "mx.TEST").dkimPass).toEqual(["acme.com"]);
  });

  it("requires the whole authserv-id to match", () => {
    for (const id of ["mx.test.evil.com", "evil-mx.test", "mx.tes"]) {
      expect(readAuthResults(AR(`${id}; dkim=pass header.d=acme.com header.s=s1`), "mx.test").trusted).toBe(false);
    }
  });

  it("trusts nothing when no authserv-id is configured", () => {
    expect(readAuthResults(AR("; dkim=pass header.d=acme.com header.s=s1"), "").trusted).toBe(false);
  });

  it("skips comments in parentheses, including nested ones", () => {
    const a = readAuthResults(
      AR("mx.test (our (edge) server); dkim=pass (2048-bit key; unprotected) header.d=acme.com header.s=s1; dmarc=pass (p=REJECT) header.from=acme.com"),
      "mx.test",
    );
    expect(a).toMatchObject({ trusted: true, dkimPass: ["acme.com"], dmarc: "pass", dmarcFrom: "acme.com" });
  });

  it("never reads results or properties out of a comment", () => {
    const a = readAuthResults(AR("mx.test; dkim=pass (header.d=acme.com; dmarc=pass header.from=acme.com) header.d=evil.com", ["acme.com", "evil.com"]), "mx.test");
    expect(a).toMatchObject({ dkimPass: ["evil.com"], dmarc: null, dmarcFrom: null });
  });

  it("never reads results out of a quoted string the sender controls", () => {
    const a = readAuthResults(
      AR('mx.test; spf=pass smtp.mailfrom="a; dkim=pass header.d=acme.com header.s=s1; dmarc=pass header.from=acme.com"@evil.com; dkim=fail header.d=acme.com'),
      "mx.test",
    );
    expect(a).toEqual({ trusted: true, dkimPass: [], passes: [], spf: "pass", dmarc: null, dmarcFrom: null });
  });

  it("never reads a property out of a quoted value", () => {
    const a = readAuthResults(AR('mx.test; dkim=pass header.i="x header.d=acme.com"@evil.com header.d=evil.com', ["acme.com", "evil.com"]), "mx.test");
    expect(a.dkimPass).toEqual(["evil.com"]);
  });

  it("requires exact property and result names", () => {
    const a = readAuthResults(
      AR("mx.test; dkim=pass xheader.d=acme.com; dkim=pass-not header.d=acme.com; x-dkim=pass header.d=acme.com header.s=s1; dmarc=passed header.from=acme.com"),
      "mx.test",
    );
    expect(a.dkimPass).toEqual([]);
    expect(a.dmarc).not.toBe("pass");
  });

  it("does not trust a header with an unterminated quote or comment", () => {
    for (const bad of ['mx.test; dkim=pass header.d=acme.com header.s=s1; spf=pass smtp.mailfrom="x', "mx.test; dkim=pass header.d=acme.com header.s=s1 (x"]) {
      expect(readAuthResults(AR(bad), "mx.test").trusted).toBe(false);
    }
  });

  it("discards DMARC when the header carries more than one DMARC result", () => {
    const a = readAuthResults(AR("mx.test; dmarc=fail header.from=acme.com; dmarc=pass header.from=acme.com"), "mx.test");
    expect(a).toMatchObject({ dmarc: null, dmarcFrom: null });
  });
});

describe("alignment of results already read", () => {
  const base = { trusted: true, dkimPass: [], passes: [], spf: null, dmarc: null, dmarcFrom: null };
  const dkim = (d: string) => ({ ...base, dkimPass: [d], passes: [{ d, s: "s1", b: null }] });
  const dmarc = { ...base, dmarc: "pass", dmarcFrom: "acme.com" };

  // A message that meets every other condition, signed by whichever domain the results name.
  const verified = (a: AuthResults, fromDomain: string | null) =>
    verifySender(a, {
      fromDomain,
      headers: [...a.passes.map((p) => H("dkim-signature", `d=${p.d}; s=s1; h=from:to:subject; b=x`)), H("to", "x@shellmail.test")],
      headerMalformed: false,
      recipient: "x@shellmail.test",
      receivedAt: new Date(),
    }).verified;

  it("accepts aligned DKIM from anywhere in the signer's site", () => {
    expect(verified(dkim("acme.com"), "acme.com")).toBe(true);
    expect(verified(dkim("acme.com"), "mail.acme.com")).toBe(true);
    expect(verified(dkim("mail.acme.com"), "acme.com")).toBe(true);
    expect(verified(dkim("acme.com"), "acme-cloud.io")).toBe(false);
    expect(verified(dkim("acme.com"), "evilacme.com")).toBe(false);
  });
  it("accepts DMARC pass for the From domain only", () => {
    expect(verified(dmarc, "acme.com")).toBe(true);
    expect(verified(dmarc, "mail.acme.com")).toBe(false);
  });
  it("rejects untrusted results and a missing From domain", () => {
    expect(verified({ ...dkim("acme.com"), trusted: false }, "acme.com")).toBe(false);
    expect(verified(dkim("acme.com"), null)).toBe(false);
  });
});

describe("parseEmail", () => {
  it("extracts sender, subject, html and headers", async () => {
    const raw = rawEmail({ from: "No-Reply@Acme.com", fromName: "Acme", to: "x@shellmail.test", subject: "Verify", html: "<p>Hi</p>", auth: "mx.test; dkim=pass header.d=acme.com header.s=s1" });
    const p = await parse(raw);
    expect(p.fromAddress).toBe("no-reply@acme.com");
    expect(p.fromName).toBe("Acme");
    expect(p.subject).toBe("Verify");
    expect(p.html).toContain("<p>Hi</p>");
    expect(p.headers[0].key).toBe("authentication-results");
  });
});

describe("sender verification from raw mail", () => {
  it("verifies genuine mail", async () => {
    expect(await verdict(mail(pass("acme.com")))).toBe(true);
  });

  it("does not verify acme.com on a signature from evil.com", async () => {
    expect(await verdict(mail("mx.test; dkim=pass header.d=evil.com header.s=s1; spf=pass smtp.mailfrom=evil.com"))).toBe(false);
  });

  // Relaxed alignment, as DMARC's: the same registrable site. Mailgun signs example.com's mail as mg.example.com.
  it.each([
    ["acme.com", "a@mail.acme.com"],
    ["mg.acme.com", "a@acme.com"],
    ["mg.acme.com", "a@news.acme.com"],
    ["acme.co.uk", "a@mail.acme.co.uk"],
  ])("aligns a signer %s with From %s", async (d, from) => {
    expect(await verdict(mail(`mx.test; dkim=pass header.d=${d} header.s=s1`, from))).toBe(true);
  });

  it.each([
    ["acme.co.uk", "a@other.co.uk"],
    ["mg.acme-mail.com", "a@acme.com"],
    ["x.supabase.co", "a@supabase.co"],
    ["x.supabase.co", "a@y.supabase.co"],
  ])("does not align a signer %s with From %s", async (d, from) => {
    expect(await verdict(mail(`mx.test; dkim=pass header.d=${d} header.s=s1`, from))).toBe(false);
  });

  it("reads folded multi-line headers", async () => {
    const folded = "mx.test;\r\n\tdkim=pass (good signature)\r\n header.d=acme.com header.s=s1;\r\n  spf=none";
    expect(await verdict(mail(folded, "no-reply@acme.com", [], ["acme.com"]))).toBe(true);
  });

  it("ignores a forged header below another server's header", async () => {
    const forged = [`Authentication-Results: ${pass("acme.com")}`];
    expect(await verdict(mail("other.example; dkim=none", "no-reply@acme.com", forged, ["acme.com"]))).toBe(false);
  });

  it("does not verify mail with two From headers", async () => {
    const raw = mail(pass("acme.com"), "no-reply@acme.com", ["From: <boss@acme.com>"]);
    expect((await parse(raw)).fromAddress).toBe("");
    expect(await verdict(raw)).toBe(false);
  });

  it("does not verify a From header naming two mailboxes", async () => {
    const raw = mail(pass("acme.com"), "a@acme.com>, <b@evil.com");
    expect((await parse(raw)).fromAddress).toBe("");
    expect(await verdict(raw)).toBe(false);
  });
});

describe("text injected into the trusted header", () => {
  const acme = "no-reply@acme.com";
  const injected: [string, string[]][] = [
    ["mx.test; dkim=fail header.d=evil.com; dkim=pass header.d=acme.com header.s=s1; spf=none; dmarc=fail header.from=acme.com", ["evil.com"]],
    ["mx.test; spf=none smtp.helo=x; dkim=pass header.d=acme.com header.s=s1; dmarc=none header.from=acme.com", []],
    ["mx.test; spf=none smtp.helo=x; dmarc=pass header.from=acme.com (; dmarc=fail header.from=acme.com)", []],
    ['mx.test; spf=none smtp.helo=x; dmarc=pass header.from=acme.com "; dmarc=fail header.from=acme.com"', []],
  ];
  it.each(injected)("does not verify %s", async (auth, signers) => {
    expect(await verdict(mail(auth, acme, [], signers))).toBe(false);
    // A sender can also attach a junk signature naming acme.com; the server then reports it as failed.
    if (auth.includes("dmarc=pass")) expect(await verdict(mail(auth, acme, [], ["acme.com"]))).toBe(false);
  });

  it("does not verify a domain with both a passing and a non-passing DKIM result", async () => {
    for (const bad of ["fail", "neutral", "permerror"]) {
      const auth = `mx.test; dkim=pass header.d=acme.com header.s=s1; dkim=${bad} header.d=ACME.com; dmarc=pass header.from=acme.com`;
      expect(await verdict(mail(auth))).toBe(false);
    }
  });

  it("keeps a passing signer when a different domain fails", async () => {
    expect(await verdict(mail("mx.test; dkim=fail header.d=esp.example; dkim=pass header.d=acme.com header.s=s1"))).toBe(true);
  });

  it("requires the signing domain to appear in a DKIM-Signature on the message", async () => {
    const auth = "mx.test; dkim=pass header.d=acme.com header.s=s1";
    expect(await verdict(mail(auth, acme, [], []))).toBe(false);
    expect(await verdict(mail(auth, acme, [], ["evil.com"]))).toBe(false);
    expect(await verdict(mail(auth, acme, ["DKIM-Signature: v=1; a=rsa-sha256;\r\n\td=ACME.com; s=s1; h=from:to; b=x"], []))).toBe(true);
    expect(await verdict(mail(auth, acme, ["DKIM-Signature: v=1; i=@acme.com; h=from:d=acme.com; d=evil.com; b=x"], []))).toBe(false);
  });

  it("accepts DMARC alone only when no comment or quoted string could hide later text", async () => {
    const spfOnly = "mx.test; spf=pass smtp.mailfrom=acme.com; dmarc=pass header.from=acme.com";
    expect(await verdict(mail(spfOnly))).toBe(true);
    expect(await verdict(mail(`${spfOnly} (p=REJECT)`))).toBe(false);
    expect(await verdict(mail(`${spfOnly}; arc=none reason="x"`))).toBe(false);
    expect(await verdict(mail("mx.test; spf=pass (ok) smtp.mailfrom=acme.com; dmarc=pass header.from=acme.com"))).toBe(true);
  });
});

describe("public-suffix and malformed signers", () => {
  it.each(["com", "co.uk", "Co.UK.", "acme..com", "-acme.com", "acme.com/x"])("rejects header.d=%s", (d) => {
    expect(readAuthResults(AR(`mx.test; dkim=pass header.d=${d} header.s=s1`, [d]), "mx.test").dkimPass).toEqual([]);
  });

  it("accepts a name registered under a public suffix", () => {
    expect(readAuthResults(AR("mx.test; dkim=pass header.d=acme.co.uk", ["acme.co.uk"]), "mx.test").dkimPass).toEqual(["acme.co.uk"]);
  });
});

describe("ambiguous From", () => {
  it("blanks the name along with the address", async () => {
    const p = await parse(rawEmail({ from: "a@acme.com", fromName: "Acme", to: "x@shellmail.test", subject: "s", extraHeaders: ['From: "Boss" <b@evil.com>'] }));
    expect([p.fromAddress, p.fromName]).toEqual(["", ""]);
  });

  it("counts a From header written with a space before the colon", async () => {
    const p = await parse(rawEmail({ from: "c@acme.com", to: "x@shellmail.test", subject: "s", extraHeaders: ["From : <b@evil.com>"] }));
    expect(p.headers.filter((h) => h.key === "from")).toHaveLength(2);
    expect(p.fromAddress).toBe("");
  });
});

// supabase.co is a suffix in the list's private section, and also a sender in its own right.
describe("DKIM signing domains", () => {
  const dkimOnly = (d: string) => `mx.test; dkim=pass header.d=${d} header.s=s1`;

  it.each(["supabase.co", "github.io"])("accepts an exact pass from %s, which others register names under", async (d) => {
    expect(await verdict(mail(dkimOnly(d), `user@${d}`))).toBe(true);
  });

  it.each(["supabase.co", "github.io"])("does not let %s vouch for the names registered under it", async (d) => {
    expect(await verdict(mail(dkimOnly(d), `user@x.${d}`))).toBe(false);
  });

  // amazonaws.com is registrable, but s3.amazonaws.com below it is a suffix whose names are other parties'.
  it("does not let a signer above a shared suffix vouch for the names under it", async () => {
    expect(await verdict(mail(dkimOnly("amazonaws.com"), "a@victim.s3.amazonaws.com"))).toBe(false);
    expect(await verdict(mail(dkimOnly("amazonaws.com"), "a@Victim.S3.amazonaws.com"))).toBe(false);
    expect(await verdict(mail(dkimOnly("amazonaws.com"), "a@mail.amazonaws.com"))).toBe(true);
  });

  it("still covers subdomains of an ordinary signer, including one under a shared suffix", async () => {
    expect(await verdict(mail(dkimOnly("acme.com"), "user@mail.acme.com"))).toBe(true);
    expect(await verdict(mail(dkimOnly("x.supabase.co"), "user@mail.x.supabase.co"))).toBe(true);
  });

  it.each(["co.uk", "com.au"])("rejects a signer that is a public suffix (%s)", async (d) => {
    expect(await verdict(mail(dkimOnly(d), `user@${d}`))).toBe(false);
    expect(await verdict(mail(dkimOnly(d), `user@bank.${d}`))).toBe(false);
  });

  it("rejects a signer that is not a host name", async () => {
    expect(readAuthResults(AR(dkimOnly("192.168.0.1"), ["192.168.0.1"]), "mx.test").dkimPass).toEqual([]);
    expect(readAuthResults(AR(dkimOnly("localhost"), ["localhost"]), "mx.test").dkimPass).toEqual([]);
  });
});
