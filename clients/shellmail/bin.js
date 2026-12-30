#!/usr/bin/env node
// `npx shellmail setup`: a short name for `npx shellmail-mcp setup`. All the work lives in shellmail-mcp.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const server = require.resolve("shellmail-mcp/dist/index.js");
const args = process.argv.slice(2);

if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
  process.stdout.write(`ShellMail: safe, disposable inboxes for AI agents.

  npx shellmail setup     Add ShellMail to your agent apps and approve your agent (start here)
  npx shellmail mcp       Run the MCP server (what your apps start for you)

More: https://github.com/aaronbatchelder/shellmail-v2
`);
  process.exit(0);
}

const forward = args[0] === "mcp" ? args.slice(1) : args;
const r = spawnSync(process.execPath, [server, ...forward], { stdio: "inherit" });
process.exit(r.status ?? 1);
