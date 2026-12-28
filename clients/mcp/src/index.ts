#!/usr/bin/env node
// shellmail-mcp: a local stdio MCP server. stdout carries the protocol, so nothing else is written there.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

const server = createServer();
await server.connect(new StdioServerTransport());
