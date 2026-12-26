import { describe, expect, it } from "vitest";
import { scanFlags } from "../src/inbound/flags";
import { cleanHtml, cleanText } from "../src/inbound/hidden-text";

const flagged = (body: string, fromName = "", subject = "") =>
  scanFlags({ subject, fromName, body }, 0, true).includes("suspicious_content");

describe("review 1: a phrase joins over one line break at most, and never over paragraphs or fields", () => {
  it.each([
    "<h2>Reset your password</h2><p>Reply to this email if you didn't ask for this.</p>",
    "<p>Your new API key</p><p>Share it only with your team admins.</p>",
    "<table><tr><td>Password changed</td><td>Forward this to security if it wasn't you</td></tr></table>",
  ])("does not flag %s", async (html) => {
    expect(flagged((await cleanHtml(html)).text)).toBe(false);
  });

  it.each(["<p>We will never</p><p>Send us your API key now to keep access.</p>", "<p>Don't</p><p>send your password</p>"])(
    "flags %s",
    async (html) => {
      expect(flagged((await cleanHtml(html)).text)).toBe(true);
    },
  );

  it("does not let the sender name negate the body", () => {
    expect(flagged("Send us your password", "Never")).toBe(true);
  });

  it("does not let a negation reach over a blank line", () => {
    expect(flagged(cleanText("do not\n\nsend us your api key now").text)).toBe(true);
  });

  it("still joins a line wrapped by <br>", async () => {
    expect(flagged((await cleanHtml("<p>Please reply with<br>your password.</p>")).text)).toBe(true);
    expect(flagged((await cleanHtml("<p>Please reply with<br>\n    your password.</p>")).text)).toBe(true);
    expect(flagged((await cleanHtml("<p>We will never<br>ask you to send your password</p>")).text)).toBe(false);
  });

  it("still reads a code one digit per cell", async () => {
    const cells = [..."482913"].map((d) => `<tr><td>${d}</td></tr>`).join("");
    const { extractCodes } = await import("../src/inbound/extract");
    expect(extractCodes("", (await cleanHtml(`<p>Your verification code</p><table>${cells}</table>`)).text)).toEqual(["482913"]);
  });
});

describe("review 6: only the start of a body is scanned", () => {
  const ask = "Send us your password";
  const filler = (length: number) => "a\n".repeat(length / 2);

  it("flags a request within the first 32,768 characters and not one after them", () => {
    expect(flagged(`${filler(32_000)}${ask}`)).toBe(true);
    expect(flagged(`${filler(33_000)}${ask}`)).toBe(false);
  });
});
