import { describe, expect, it } from "vitest";
import { extractLinks } from "../src/inbound/extract";
import { cleanHtml, cleanText } from "../src/inbound/hidden-text";

const found = async (html: string, site: string) => {
  const clean = await cleanHtml(html);
  return extractLinks(clean.links, clean.text, site, clean.actionLinks).kept.map(({ url, rank }) => ({ url, rank }));
};

describe("held-out class E: missed links", () => {
  it.each(["Https://acme.com/verify", "hTTpS://acme.com/verify"])("reads the href %s", async (href) => {
    expect(await found(`<a href="${href}">Open</a>`, "acme.com")).toEqual([{ url: "https://acme.com/verify", rank: 10 }]);
  });

  it.each(["Sign in to Acme", "Log in", "<b>Verify</b> email", "Confirm my address", "Activate account", "Complete your registration",
    "E-Mail bestätigen", "Se connecter", "Iniciar sesión", "ログインする", "验证邮箱", '<img src="b.png" alt="Sign in">'])(
    "ranks a link labelled %s",
    async (label) => {
      const html = `<a href="https://acme.example/help">Help centre</a><a href="https://team.acme.example/z/Qm9">${label}</a>`;
      expect(await found(html, "acme.example")).toEqual([
        { url: "https://team.acme.example/z/Qm9", rank: 10 },
        { url: "https://acme.example/help", rank: 0 },
      ]);
    },
  );

  it("ranks the call to action on the sender's click-tracking subdomain", async () => {
    const html = `<a href="https://click.mail.acme.com/ls/c?u=9f">Confirm email</a>`;
    expect(await found(html, "acme.com")).toEqual([{ url: "https://click.mail.acme.com/ls/c?u=9f", rank: 10 }]);
  });

  it("gives no rank for hidden or unrelated labels", async () => {
    const html = `<a href="https://acme.com/a">Read the blog<span hidden>Sign in</span></a><a href="https://acme.com/b">Our design insights</a>`;
    expect((await found(html, "acme.com")).map((l) => l.rank)).toEqual([0, 0]);
  });

  it("does not keep another domain's link for its label", async () => {
    expect(await found(`<a href="https://evil.test/a">Sign in</a>`, "acme.com")).toEqual([]);
  });

  it.each(["<https://acme.com/m/Qm9>", "Open it:\n<https://acme.com/m/Qm9>\nThanks"])("reads a bare URL in angle brackets: %j", (text) => {
    expect(extractLinks([], cleanText(text).text, "acme.com").kept.map((l) => l.url)).toEqual(["https://acme.com/m/Qm9"]);
  });

  // The label is capped, so many links cost what the parser costs; 20k keeps this steady on a busy machine.
  it.each([
    ["one long label", `<a href="https://acme.com/a">${"sign ".repeat(400_000)}</a>`],
    ["many labelled links", `<a href="https://acme.com/a">Sign in</a>`.repeat(20_000)],
    ["long alt", `<a href="https://acme.com/a"><img alt="${"log ".repeat(500_000)}"></a>`],
  ])("handles about 2 MB quickly: %s", async (_name, html) => {
    const start = Date.now();
    await found(html, "acme.com");
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
