import { expect, it } from "vitest";
import { clientOf } from "../src/client";

it.each([
  ["mcp/2.0.1", "mcp"],
  ["clawhub-skill/1.0.0", "clawhub-skill"],
  ["cli/2.0.0-beta.1", "cli"],
  [" sdk/0.1.0 ", "sdk"],
  ["canary/1", "other"],
  ["MCP/1", "other"],
  ["mcp", "other"],
  ["mcp/", "other"],
  ["owner@example.com/1", "other"],
  ["mcp/1.0; drop table", "other"],
  [`mcp/${"1".repeat(40)}`, "other"],
  ["", "none"],
  [undefined, "none"],
] as const)("%s -> %s", (header, expected) => {
  expect(clientOf(header)).toBe(expected);
});
