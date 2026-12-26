import { describe, expect, it } from "vitest";
import { extractLinks } from "../src/inbound/extract";

const ranks = (text: string) => extractLinks([], text, "acme.com").kept.map((l) => l.rank);
const plain = "https://acme.com/z/Qm9";

describe("verification words in a URL", () => {
  it.each([
    "email-verification", "Verified", "account-confirmation", "activation", "log-in", "log_in", "sign_in", "sign-in", "onetime", "one-time", "one_time",
  ])("ranks a path containing %s", (word) => {
    expect(extractLinks([`https://acme.com/${word}/9`], "", "acme.com").kept[0]!.rank).toBe(10);
  });
});

describe("a bare URL ranks by the words introducing it", () => {
  it.each([
    `Tap to sign in: ${plain}`,
    `Here is your magic link for Acme:\n\n${plain}`,
    `Use this to log in\n${plain}`,
    `Please verify your address.\r\n\r\n<${plain}>`,
    `Confirmation needed:\n  \n${plain}`,
    `Activate your seat\n${plain}`,
    `Reset it here\n${plain}`,
    `Signing in? Open this\n${plain}`,
  ])("%j", (text) => {
    expect(ranks(text)).toEqual([10]);
  });

  it.each([
    `Read our latest post: ${plain}`,
    `Sign in any time.\nThanks for reading.\n${plain}`,
    `${plain}\nthen sign in`,
    `Sign in ${"and then read on ".repeat(20)}${plain}`,
    `Our design insights\n${plain}`,
  ])("gives %j no rank", (text) => {
    expect(ranks(text)).toEqual([0]);
  });

  it("does not pass one URL's words on to the next", () => {
    expect(ranks(`Sign in: https://acme.com/a\nhttps://acme.com/b`)).toEqual([10, 0]);
    expect(ranks(`https://acme.com/verify\nhttps://acme.com/b`)).toEqual([10, 0]);
    expect(ranks(`https://acme.com/verify | https://acme.com/b`)).toEqual([10, 0]);
  });

  it("ranks an href that the text introduces", () => {
    expect(extractLinks([plain], `Your magic link:\n${plain}`, "acme.com").kept).toMatchObject([{ rank: 10 }]);
  });

  it.each([
    ["many URLs", "https://acme.com/a\n".repeat(110_376)],
    ["many URLs on one line", "https://acme.com/a(".repeat(110_376)],
    ["blank lines", `sign in${"\n".repeat(2_097_152)}${plain}`],
    ["action words", `${"sign in ".repeat(262_144)}${plain}`],
  ])("handles 2 MB quickly: %s", (_name, text) => {
    const start = Date.now();
    extractLinks([], text, "acme.com");
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
