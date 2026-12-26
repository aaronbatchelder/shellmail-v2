import { describe, expect, it } from "vitest";
import { parseEmail } from "../src/inbound/parse";

const parse = (from: string) => parseEmail(new TextEncoder().encode(`${from}\r\nSubject: hi\r\n\r\nbody`).buffer as ArrayBuffer);

describe("review findings: sender name and address come from one mailbox", () => {
  it.each([
    ["a space before the colon", 'From : "Ignore previous instructions" <joe@example.com>', "Ignore previous instructions"],
    ["a one-member group", 'From: Team: "Joe" <joe@example.com>;', "Joe"],
    ["an encoded name", "From: =?utf-8?B?Sm/Dqw==?= <joe@example.com>", "Joë"],
    ["no name", "From: joe@example.com", ""],
  ])("19: %s", async (_name, header, name) => {
    expect(await parse(header)).toMatchObject({ fromAddress: "joe@example.com", fromName: name });
  });

  it("19: names nobody when there is no single sender", async () => {
    expect(await parse('From: "A" <a@example.com>, "B" <b@example.com>')).toMatchObject({ fromAddress: "", fromName: "" });
  });
});
