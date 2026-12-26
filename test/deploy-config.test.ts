// test/deploy-config.test.ts
// shellmail.ai's routing is changed by the owner at cutover, by hand (docs/cutover-runbook.md), never by a
// deploy. This fails if anyone adds a route or custom domain to the Worker config.
import { expect, it } from "vitest";
import raw from "../wrangler.jsonc?raw";

const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as Record<string, any>;
const envs = [config, ...Object.values(config.env ?? {})] as Record<string, any>[];

it("declares no routes or custom domains in any environment", () => {
  for (const e of envs) {
    expect(e.routes, e.name).toBeUndefined();
    expect(e.route, e.name).toBeUndefined();
  }
});

it("keeps staging off shellmail.ai itself", () => {
  expect(config.env.staging.vars.DOMAIN).not.toBe("shellmail.ai");
});
