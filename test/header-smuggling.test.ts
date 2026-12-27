// The server's DKIM verifier and our parser must see the same header block, or what was signed is not what we read.
import { describe, expect, it } from "vitest";
import { readAuthResults, verifySender } from "../src/inbound/auth-results";
import { parseEmail } from "../src/inbound/parse";

const INBOX = "victim7inbox@shellmail.test";
const RECEIVED = new Date("2026-12-25T10:00:00Z");
const AR = "Authentication-Results: mx.test; dkim=pass header.d=bank.com header.s=s1 header.b=QWERTYui; dmarc=pass header.from=bank.com";
const SIG = "DKIM-Signature: v=1; a=rsa-sha256; d=bank.com; s=s1; h=From:To:Subject:Date;\r\n\tbh=AAAA=; b=QWERTYuiopASDFGH=";
const TOP = [AR, SIG, "From: Bank <alerts@bank.com>", `To: ${INBOX}`, "Subject: Code"];
const GENUINE = [SIG, "From: Bank <alerts@bank.com>", "To: someone-else@gmail.com", "Subject: Your statement"];

async function judge(raw: string) {
  const p = await parseEmail(new TextEncoder().encode(raw).buffer as ArrayBuffer);
  return verifySender(readAuthResults(p.headers, "mx.test"), {
    fromDomain: "bank.com", headers: p.headers, headerMalformed: p.headerMalformed, recipient: INBOX, receivedAt: RECEIVED,
  });
}
const message = (headers: string[]) => [...headers, "", "Your code is 731904"].join("\r\n");
const malformed = { verified: false, reason: "header_malformed" };

describe("header block", () => {
  it("verifies well-formed mail, with folded lines and UTF-8 in values and body", async () => {
    expect(await judge(message([...TOP, "X-Note: Zoë\r\n  wrote this", "X-Empty:"]) + "\n\r\u0000 Xö")).toEqual({ verified: true });
  });

  // The parser stops at each of these; a verifier that reads on would check the headers below.
  it.each(["Your bank.com security code is 731904", "X\u00f6: 1", "\u0000", "Note from bank", "To B: x"])("is malformed with the separator %j", async (line) => {
    expect(await judge(message([...TOP, line, ...GENUINE]))).toEqual(malformed);
  });

  it.each([
    ["a bare-LF blank line", "X-A: a\n\nTo: other@gmail.com"],
    ["a bare LF", "X-A: a\nTo: other@gmail.com"],
    ["a bare CR", "X-A: a\rTo: other@gmail.com"],
    ["a doubled CR", "X-A: a\r"],
    ["a NUL in a value", "X-A: a\u0000b"],
    ["a space before the colon", "X-A : a"],
    ["an empty name", ": a"],
    ["a line of whitespace", " \t"],
  ])("is malformed with %s", async (_name, line) => {
    expect(await judge(message([...TOP, line, "X-B: b"]))).toEqual(malformed);
  });

  it("is malformed when it starts with a continuation", async () => {
    expect(await judge(message([" X-A: a", ...TOP]))).toEqual(malformed);
  });

  it("is malformed when it is empty, or ends at a bare-LF blank line with a CRLFCRLF far down the body", async () => {
    expect(await judge(message([]))).toEqual(malformed);
    expect(await judge(TOP.join("\n") + "\n\n" + "x".repeat(100_000) + "\r\n\r\nmore")).toEqual(malformed);
  });

  it("is malformed when no blank line ends it", async () => {
    expect(await judge(TOP.join("\r\n"))).toEqual(malformed);
  });
});
