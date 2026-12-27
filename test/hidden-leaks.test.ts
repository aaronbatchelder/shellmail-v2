import { describe, expect, it } from "vitest";
import { cleanHtml } from "../src/inbound/hidden-text";

const text = async (style: string) => (await cleanHtml(`<div style="${style}">x</div>`)).text;
const links = async (html: string) => (await cleanHtml(html)).links;
const url = "https://acme.com/v";

describe("review 5: hidden text and links that still showed", () => {
  it.each([
    "font:0vw serif", "font:0cm serif", "font:bold 0vh/1 a", "font:0.0ex a", "font:0mm a", "font:0Q a", "font:0pc a", "font-size:0vmin",
    "color:rgb(0 0 0 / none)", "color:hsl(0 0% 0% / none)",
    "color:hsl(none 0% 100%)", "color:hsl(0 none 100%)",
    "background:black;color:rgb(none none none)", "background:black;color:hsl(0 0% none)",
    "position:absolute;clip:rect(auto auto 0 auto)", "position:absolute;clip:rect(auto, 0, auto, auto)",
  ])("hides %s", async (style) => {
    expect(await text(style)).toBe("");
  });

  it.each([
    "font:2vw serif", "font:oblique 0deg 16px a", "position:absolute;clip:rect(auto auto auto auto)",
    "position:absolute;clip:rect(0 auto auto 0)", "position:absolute;clip:rect(auto, 20px, 20px, auto)",
  ])("shows %s", async (style) => {
    expect(await text(style)).toBe("x");
  });

  it.each([
    ['CSS width beating the attribute', '<img width="600" style="width:1px" src="p">'],
    ["a zero max-width", '<img style="max-width:0" src="p">'],
    ["a zero max-height", '<img width="600" style="max-height:0px" src="p">'],
  ])("drops a link holding only an image with %s", async (_name, img) => {
    expect(await links(`<a href="${url}">${img}</a>`)).toEqual([]);
  });

  it("keeps an image that CSS makes bigger than its attribute", async () => {
    expect(await links(`<a href="${url}"><img width="1" style="width:200px" src="p"></a>`)).toEqual([url]);
  });

  it("decodes every named entity in body text and styles", async () => {
    expect((await cleanHtml("<p>48&ZeroWidthSpace;2913 &lpar;ok&rpar;</p>")).text).toBe("482913 (ok)");
    expect(await links(`<a href="${url}">&ZeroWidthSpace;&NoBreak;</a>`)).toEqual([]);
    expect(await text("display&colon;none")).toBe("");
    expect(await text("font-size&colon;0&semi;")).toBe("");
  });

  it("shows visibility:initial under a hidden parent; unset and revert still inherit", async () => {
    const inside = async (value: string) =>
      (await cleanHtml(`<div style="visibility:hidden"><p style="visibility:${value}">x</p></div>`)).text;
    expect(await inside("initial")).toBe("x");
    expect(await inside("unset")).toBe("");
    expect(await inside("revert")).toBe("");
  });

  it.each([
    ["entity names", `<p>${"&ZeroWidthSpace".repeat(131_072)}</p>`],
    ["ampersands", `<p>${"&".repeat(2_097_152)}</p>`],
    ["numeric entities", `<p>${"&#".repeat(1_048_576)}</p>`],
    ["clip values", `<div style="position:absolute;clip:rect(${"auto ".repeat(419_430)})">x</div>`],
    ["font digits", `<div style="font:${"0".repeat(2_097_152)}x">x</div>`],
  ])("handles 2 MB quickly: %s", async (_name, html) => {
    const start = Date.now();
    await cleanHtml(html);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
