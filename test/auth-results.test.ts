import { describe, expect, it } from "vitest";
import { isSenderVerified, readAuthResults } from "../src/inbound/auth-results";
import { parseEmail } from "../src/inbound/parse";
import { domainOf } from "../src/lib/domains";
import { pass, rawEmail } from "./helpers";

const H = (key: string, value: string) => ({ key, value });
const AR = (value: string) => [H("authentication-results", value)];
const parse = (raw: string) => parseEmail(new TextEncoder().encode(raw).buffer as ArrayBuffer);

// The whole path: raw bytes -> parsed headers and From -> verdict.
async function verdict(raw: string): Promise<boolean> {
  const p = await parse(raw);
  return isSenderVerified(readAuthResults(p.headers, "mx.test"), domainOf(p.fromAddress));
}
const mail = (auth: string | undefined, from = "no-reply@acme.com", extraHeaders?: string[]) =>
  rawEmail({ from, to: "x@shellmail.test", subject: "Verify", text: "hi", auth, extraHeaders });

describe("readAuthResults", () => {
  it("reads the topmost trusted header", () => {
    const a = readAuthResults(AR("mx.test; dkim=pass header.d=acme.com; spf=pass; dmarc=pass header.from=acme.com"), "mx.test");
    expect(a).toEqual({ trusted: true, dkimPass: ["acme.com"], spf: "pass", dmarc: "pass", dmarcFrom: "acme.com" });
  });

  it("ignores headers from other servers", () => {
    expect(readAuthResults(AR("evil.example; dkim=pass header.d=acme.com"), "mx.test").trusted).toBe(false);
  });

  it("ignores attacker headers below the trusted one", () => {
    const a = readAuthResults(
      [
        H("authentication-results", "mx.test; dkim=fail header.d=acme.com; dmarc=fail header.from=acme.com"),
        H("authentication-results", "mx.test; dkim=pass header.d=acme.com; dmarc=pass header.from=acme.com"),
      ],
      "mx.test",
    );
    expect(a.dkimPass).toEqual([]);
    expect(a.dmarc).toBe("fail");
  });

  it("never looks past the first header, even when that one is from another server", () => {
    for (const first of ["authentication-results", "arc-authentication-results"]) {
      const a = readAuthResults(
        [H(first, "i=1; other.example; dkim=none"), H("authentication-results", pass("acme.com"))],
        "mx.test",
      );
      expect(a).toEqual({ trusted: false, dkimPass: [], spf: null, dmarc: null, dmarcFrom: null });
    }
  });

  it("reads ARC authentication results", () => {
    const a = readAuthResults([H("arc-authentication-results", "i=1; mx.test; dkim=pass header.d=acme.com")], "mx.test");
    expect(a.dkimPass).toEqual(["acme.com"]);
  });

  it("matches the authserv-id case-insensitively, with an optional version", () => {
    expect(readAuthResults(AR("MX.Test 1; DKIM=Pass header.d=ACME.com"), "mx.TEST").dkimPass).toEqual(["acme.com"]);
  });

  it("requires the whole authserv-id to match", () => {
    for (const id of ["mx.test.evil.com", "evil-mx.test", "mx.tes"]) {
      expect(readAuthResults(AR(`${id}; dkim=pass header.d=acme.com`), "mx.test").trusted).toBe(false);
    }
  });

  it("trusts nothing when no authserv-id is configured", () => {
    expect(readAuthResults(AR("; dkim=pass header.d=acme.com"), "").trusted).toBe(false);
  });

  it("skips comments in parentheses, including nested ones", () => {
    const a = readAuthResults(
      AR("mx.test (our (edge) server); dkim=pass (2048-bit key; unprotected) header.d=acme.com; dmarc=pass (p=REJECT) header.from=acme.com"),
      "mx.test",
    );
    expect(a).toMatchObject({ trusted: true, dkimPass: ["acme.com"], dmarc: "pass", dmarcFrom: "acme.com" });
  });

  it("never reads results or properties out of a comment", () => {
    const a = readAuthResults(AR("mx.test; dkim=pass (header.d=acme.com; dmarc=pass header.from=acme.com) header.d=evil.com"), "mx.test");
    expect(a).toMatchObject({ dkimPass: ["evil.com"], dmarc: null, dmarcFrom: null });
  });

  it("never reads results out of a quoted string the sender controls", () => {
    const a = readAuthResults(
      AR('mx.test; spf=pass smtp.mailfrom="a; dkim=pass header.d=acme.com; dmarc=pass header.from=acme.com"@evil.com; dkim=fail header.d=acme.com'),
      "mx.test",
    );
    expect(a).toEqual({ trusted: true, dkimPass: [], spf: "pass", dmarc: null, dmarcFrom: null });
  });

  it("never reads a property out of a quoted value", () => {
    const a = readAuthResults(AR('mx.test; dkim=pass header.i="x header.d=acme.com"@evil.com header.d=evil.com'), "mx.test");
    expect(a.dkimPass).toEqual(["evil.com"]);
  });

  it("requires exact property and result names", () => {
    const a = readAuthResults(
      AR("mx.test; dkim=pass xheader.d=acme.com; dkim=pass-not header.d=acme.com; x-dkim=pass header.d=acme.com; dmarc=passed header.from=acme.com"),
      "mx.test",
    );
    expect(a.dkimPass).toEqual([]);
    expect(a.dmarc).not.toBe("pass");
  });

  it("does not trust a header with an unterminated quote or comment", () => {
    for (const bad of ['mx.test; dkim=pass header.d=acme.com; spf=pass smtp.mailfrom="x', "mx.test; dkim=pass header.d=acme.com (x"]) {
      expect(readAuthResults(AR(bad), "mx.test").trusted).toBe(false);
    }
  });

  it("discards DMARC when the header carries more than one DMARC result", () => {
    const a = readAuthResults(AR("mx.test; dmarc=fail header.from=acme.com; dmarc=pass header.from=acme.com"), "mx.test");
    expect(a).toMatchObject({ dmarc: null, dmarcFrom: null });
  });
});

describe("isSenderVerified", () => {
  const trusted = { trusted: true, dkimPass: ["acme.com"], spf: null, dmarc: null, dmarcFrom: null };
  const dmarc = { trusted: true, dkimPass: [], spf: null, dmarc: "pass", dmarcFrom: "acme.com" };

  it("accepts aligned DKIM, including subdomains of the signer", () => {
    expect(isSenderVerified(trusted, "acme.com")).toBe(true);
    expect(isSenderVerified(trusted, "mail.acme.com")).toBe(true);
    expect(isSenderVerified(trusted, "acme-cloud.io")).toBe(false);
    expect(isSenderVerified(trusted, "evilacme.com")).toBe(false);
  });
  it("does not let a subdomain signer vouch for its parent", () => {
    expect(isSenderVerified({ ...trusted, dkimPass: ["mail.acme.com"] }, "acme.com")).toBe(false);
  });
  it("accepts DMARC pass for the From domain only", () => {
    expect(isSenderVerified(dmarc, "acme.com")).toBe(true);
    expect(isSenderVerified(dmarc, "mail.acme.com")).toBe(false);
  });
  it("rejects untrusted results and a missing From domain", () => {
    expect(isSenderVerified({ ...trusted, trusted: false }, "acme.com")).toBe(false);
    expect(isSenderVerified(trusted, null)).toBe(false);
  });
});

describe("parseEmail", () => {
  it("extracts sender, subject, html and headers", async () => {
    const raw = rawEmail({ from: "No-Reply@Acme.com", fromName: "Acme", to: "x@shellmail.test", subject: "Verify", html: "<p>Hi</p>", auth: "mx.test; dkim=pass header.d=acme.com" });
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
    expect(await verdict(mail("mx.test; dkim=pass header.d=evil.com; spf=pass smtp.mailfrom=evil.com"))).toBe(false);
  });

  it("aligns parent and subdomain signers in one direction only", async () => {
    expect(await verdict(mail("mx.test; dkim=pass header.d=acme.com", "a@mail.acme.com"))).toBe(true);
    expect(await verdict(mail("mx.test; dkim=pass header.d=mail.acme.com", "a@acme.com"))).toBe(false);
  });

  it("reads folded multi-line headers", async () => {
    const folded = "mx.test;\r\n\tdkim=pass (good signature)\r\n header.d=acme.com;\r\n  spf=none";
    expect(await verdict(mail(folded))).toBe(true);
  });

  it("ignores a forged header below another server's header", async () => {
    const forged = [`Authentication-Results: ${pass("acme.com")}`];
    expect(await verdict(mail("other.example; dkim=none", "no-reply@acme.com", forged))).toBe(false);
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
