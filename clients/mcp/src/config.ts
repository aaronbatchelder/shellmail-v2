// Where the server talks to and where it keeps its credentials.
import { homedir } from "node:os";
import { join } from "node:path";

// The hosted API. Placeholder: the production hostname is not decided yet. Self-hosters set SHELLMAIL_API_URL.
export const DEFAULT_API_URL = "https://api.shellmail.ai";

// Sent on every request as `ShellMail-Client: mcp/<version>`, so the service can count installs by channel.
// Nothing else about the user or machine is sent. Keep VERSION in step with package.json (a test checks it).
export const CLIENT_CHANNEL = "mcp";
export const VERSION = "0.1.0";
export const CLIENT_ID = `${CLIENT_CHANNEL}/${VERSION}`;
export const CLIENT_HEADER = "ShellMail-Client";

export interface Config {
  apiUrl: string;
  // From SHELLMAIL_TOKEN. When set, it is always used and nothing is stored or started.
  envToken: string | null;
  // Holds `token` (mode 0600) once a human has approved, and `session.json` (0600) while approval is pending.
  configDir: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiUrl = (env.SHELLMAIL_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "");
  const envToken = env.SHELLMAIL_TOKEN?.trim() || null;
  const configDir =
    env.SHELLMAIL_CONFIG_DIR?.trim() || join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "shellmail");
  return { apiUrl, envToken, configDir };
}
