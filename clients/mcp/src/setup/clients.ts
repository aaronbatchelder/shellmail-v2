// The agent apps `shellmail setup` knows how to add ShellMail to, and how. Formats checked against each app's
// own docs on 2026-12-30. An app is offered only if it looks installed: its CLI is on PATH or its config folder
// exists. Apps with an `mcp add` command get that command (the app owns its config format); the rest get a
// careful merge into their JSON config, with a backup first.
import { access, mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { execFile } from "node:child_process";

export interface ServerCommand {
  command: string;
  args: string[];
}

export interface SetupEnv {
  home: string;
  platform: NodeJS.Platform;
  path: string;
  appData: string | undefined;
  // Runs a program with arguments (never through a shell). Replaced in tests.
  run: (file: string, args: string[]) => Promise<{ ok: boolean; output: string }>;
}

export type InstallResult = { status: "added" | "already" | "failed" | "manual"; detail: string };

export interface AgentApp {
  id: string;
  name: string;
  // Shown after setup when the app must be restarted to load a new server.
  restart: boolean;
  detect(env: SetupEnv): Promise<boolean>;
  install(env: SetupEnv, server: ServerCommand): Promise<InstallResult>;
}

export const SERVER_NAME = "shellmail";

export async function onPath(env: SetupEnv, bin: string): Promise<string | null> {
  const exts = env.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const dir of env.path.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = join(dir, bin + ext);
      try {
        await access(full, constants.X_OK);
        return full;
      } catch {
        // not here
      }
    }
  }
  return null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// An app with its own `mcp add` command. `args` builds the full argument list.
function cliApp(id: string, name: string, bin: string, args: (s: ServerCommand) => string[], restart = false): AgentApp {
  return {
    id,
    name,
    restart,
    detect: async (env) => (await onPath(env, bin)) !== null,
    async install(env, server) {
      const full = await onPath(env, bin);
      if (!full) return { status: "failed", detail: `${bin} is not on PATH` };
      // Node will not start a Windows .cmd/.bat without a shell, and a shell would mangle the arguments: hand the
      // exact command to the person instead.
      if (env.platform === "win32" && /\.(cmd|bat)$/i.test(full)) {
        return { status: "manual", detail: [bin, ...args(server)].map(winQuote).join(" ") };
      }
      const r = await env.run(full, args(server));
      if (r.ok) return { status: "added", detail: `${bin} ${args(server).join(" ")}` };
      if (/already exists|already configured|already added|already registered/i.test(r.output)) {
        return { status: "already", detail: "ShellMail was already set up here" };
      }
      return { status: "failed", detail: r.output.trim().split("\n").slice(-3).join(" ") || `${bin} failed` };
    },
  };
}

// An app configured by a JSON file whose servers live under `key` (usually "mcpServers").
function jsonApp(
  id: string,
  name: string,
  file: (env: SetupEnv) => string | null,
  detectDir: (env: SetupEnv) => string | null,
  key = "mcpServers",
  restart = true,
): AgentApp {
  return {
    id,
    name,
    restart,
    async detect(env) {
      const dir = detectDir(env);
      return dir !== null && (await exists(dir));
    },
    async install(env, server) {
      const path = file(env);
      if (!path) return { status: "failed", detail: "unsupported on this system" };
      return mergeJsonServer(path, key, { command: server.command, args: server.args });
    },
  };
}

export async function mergeJsonServer(path: string, key: string, entry: Record<string, unknown>): Promise<InstallResult> {
  let config: Record<string, unknown> = {};
  let text: string | null = null;
  try {
    text = await readFile(path, "utf8");
  } catch {
    text = null;
  }
  if (text !== null && text.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      config = parsed as Record<string, unknown>;
    } catch {
      // Never rewrite a file we cannot read faithfully (comments, trailing commas, a half-saved edit).
      return { status: "failed", detail: `could not read ${path} as plain JSON, so it was left alone` };
    }
  }
  const servers = config[key];
  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    return { status: "failed", detail: `"${key}" in ${path} is not an object, so it was left alone` };
  }
  const map = (servers ?? {}) as Record<string, unknown>;
  if (SERVER_NAME in map) return { status: "already", detail: `${path} already has "${SERVER_NAME}"` };
  map[SERVER_NAME] = entry;
  config[key] = map;
  await mkdir(dirname(path), { recursive: true });
  let detail = path;
  if (text !== null) {
    await copyFile(path, `${path}.bak`);
    detail = `${path} (backup: ${path}.bak)`;
  }
  await writeFile(path, JSON.stringify(config, null, 2) + "\n");
  return { status: "added", detail };
}

function claudeDesktopDir(env: SetupEnv): string | null {
  if (env.platform === "darwin") return join(env.home, "Library", "Application Support", "Claude");
  if (env.platform === "win32") return env.appData ? join(env.appData, "Claude") : null;
  return join(env.home, ".config", "Claude");
}

function devinDir(env: SetupEnv): string | null {
  if (env.platform === "win32") return env.appData ? join(env.appData, "devin") : null;
  return join(env.home, ".config", "devin");
}

const dashDash = (s: ServerCommand) => ["--", s.command, ...s.args];

export const APPS: AgentApp[] = [
  cliApp("claude-code", "Claude Code", "claude", (s) => ["mcp", "add", SERVER_NAME, "--scope", "user", ...dashDash(s)]),
  jsonApp(
    "claude-desktop",
    "Claude Desktop",
    (env) => {
      const d = claudeDesktopDir(env);
      return d ? join(d, "claude_desktop_config.json") : null;
    },
    claudeDesktopDir,
  ),
  cliApp("codex", "Codex (CLI, IDE extension and ChatGPT desktop app)", "codex", (s) => ["mcp", "add", SERVER_NAME, ...dashDash(s)]),
  jsonApp("cursor", "Cursor", (env) => join(env.home, ".cursor", "mcp.json"), (env) => join(env.home, ".cursor")),
  cliApp(
    "vscode",
    "VS Code (GitHub Copilot)",
    "code",
    (s) => ["--add-mcp", JSON.stringify({ name: SERVER_NAME, type: "stdio", command: s.command, args: s.args })],
    true,
  ),
  cliApp("copilot", "GitHub Copilot CLI", "copilot", (s) => ["mcp", "add", SERVER_NAME, ...dashDash(s)]),
  cliApp("gemini", "Gemini CLI", "gemini", (s) => ["mcp", "add", "-s", "user", SERVER_NAME, s.command, ...s.args]),
  jsonApp("devin", "Devin Desktop (formerly Windsurf)", (env) => {
    const d = devinDir(env);
    return d ? join(d, "mcp_config.json") : null;
  }, devinDir),
  cliApp("cline", "Cline", "cline", (s) => ["mcp", "add", SERVER_NAME, "--yes", ...dashDash(s)]),
  jsonApp("kiro", "Kiro", (env) => join(env.home, ".kiro", "settings", "mcp.json"), (env) => join(env.home, ".kiro")),
  cliApp("opencode", "OpenCode", "opencode", (s) => ["mcp", "add", SERVER_NAME, "--global", ...dashDash(s)]),
  cliApp("amp", "Amp", "amp", (s) => ["mcp", "add", SERVER_NAME, ...dashDash(s)]),
];

function winQuote(a: string): string {
  return /^[\w@./:=-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`;
}

export function realRun(file: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 60_000, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, output: `${stdout ?? ""}${stderr ?? ""}` });
    });
  });
}
