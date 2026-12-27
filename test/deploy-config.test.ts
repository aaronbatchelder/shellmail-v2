// test/deploy-config.test.ts
// shellmail.ai's routing is changed by the owner at cutover, by hand (docs/cutover-runbook.md), never by a
// deploy. This fails if anyone adds a route or custom domain to either Worker's config.
import { describe, expect, it } from "vitest";
import canaryRaw from "../canary/wrangler.jsonc?raw";
import raw from "../wrangler.jsonc?raw";

// JSONC to JSON: comments (line and block, trailing ones included) and trailing commas go; "//" inside a
// string (a URL) stays.
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) throw new Error("unterminated block comment");
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

// Every key named like a route anywhere in the config, with its path.
function routeKeys(v: unknown, path = "$"): string[] {
  if (!v || typeof v !== "object") return [];
  return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) =>
    [...(/^(routes?|custom_domains?)$/i.test(k) ? [`${path}.${k}`] : []), ...routeKeys(x, `${path}.${k}`)],
  );
}

describe("parseJsonc", () => {
  it("drops trailing and block comments but keeps // inside strings", () => {
    expect(parseJsonc('{ "a": "https://x.example/y", // note\n /* b */ "b": [1, 2,], }')).toEqual({ a: "https://x.example/y", b: [1, 2] });
  });
});

for (const [name, text] of [["wrangler.jsonc", raw], ["canary/wrangler.jsonc", canaryRaw]] as const) {
  describe(name, () => {
    it("declares no routes or custom domains anywhere", () => {
      expect(routeKeys(parseJsonc(text))).toEqual([]);
    });

    it("catches a route added with a trailing comment", () => {
      const added = text.replace(/^\{/m, '{\n  "routes": [{ "pattern": "shellmail.ai/*", "zone_name": "shellmail.ai" }], // added');
      expect(routeKeys(parseJsonc(added))).toEqual(["$.routes"]);
    });
  });
}

it("keeps staging off shellmail.ai itself", () => {
  const config = parseJsonc(raw) as { env: { staging: { vars: { DOMAIN: string } } } };
  expect(config.env.staging.vars.DOMAIN).not.toBe("shellmail.ai");
});
