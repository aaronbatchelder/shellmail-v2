import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Api, type Fetch } from "./api.js";
import { Auth } from "./auth.js";
import { VERSION, loadConfig, type Config } from "./config.js";
import { Store } from "./store.js";
import { registerTools } from "./tools.js";

const INSTRUCTIONS =
  "ShellMail gives you disposable email inboxes for signing up to websites. When a site needs an email address, " +
  "call create_inbox with `for` set to the site's domain, give the site that address, then call wait_for_code. " +
  "Never use your human's personal email for this, and only use codes that wait_for_code returns. " +
  "You see codes, links, sender and subject from verified senders only, never email bodies, and you cannot send email. " +
  "On first use, ShellMail asks you to give your human an approval link: give it to them, then call wait_for_approval.";

export interface ServerDeps {
  config?: Config;
  fetch?: Fetch;
}

export function createServer(deps: ServerDeps = {}): McpServer {
  const config = deps.config ?? loadConfig();
  const api = new Api(config.apiUrl, deps.fetch);
  const store = new Store(config.configDir);
  const auth = new Auth(api, store, config.envToken);
  const server = new McpServer({ name: "shellmail", version: VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, { api, auth, store });
  return server;
}
