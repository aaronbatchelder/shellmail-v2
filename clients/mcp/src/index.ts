#!/usr/bin/env node
// shellmail-mcp: a local stdio MCP server. stdout carries the protocol, so nothing else is written there.
// `shellmail-mcp setup` (and `npx shellmail setup`) instead runs the interactive setup in the terminal.
const argv = process.argv.slice(2);
if (argv[0] === "setup") {
  const { parseSetupArgs, runSetup, SETUP_HELP } = await import("./setup/run.js");
  const opts = parseSetupArgs(argv.slice(1));
  if ("help" in opts) {
    process.stdout.write(SETUP_HELP);
  } else {
    process.exitCode = await runSetup(opts);
  }
} else {
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { createServer } = await import("./server.js");
  const server = createServer();
  await server.connect(new StdioServerTransport());
}
