// `shellmail setup` (also `npx shellmail-mcp setup`): adds ShellMail to the agent apps on this computer, then
// walks the human through the one-time approval right here in the terminal, so every app starts approved.
// The approval link and code are shown to the person running setup, never to an agent.
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Api, ApiFailure, type Fetch, type Json } from "../api.js";
import { Auth } from "../auth.js";
import { Store } from "../store.js";
import { loadConfig, type Config } from "../config.js";
import { APPS, realRun, type AgentApp, type InstallResult, type ServerCommand, type SetupEnv } from "./clients.js";

export interface SetupOptions {
  yes: boolean; // add to every app found, without asking
  skipApproval: boolean;
  local: boolean; // point apps at this copy of the server (for testing a build), not the npm package
}

export interface SetupIO {
  out: (line: string) => void;
  ask: (question: string) => Promise<string>;
  openUrl: (url: string) => Promise<void>;
}

export interface SetupDeps {
  env?: SetupEnv;
  config?: Config;
  fetch?: Fetch;
  io?: SetupIO;
  apps?: AgentApp[];
}

export function parseSetupArgs(argv: string[]): SetupOptions | { help: true } {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  return { yes: argv.includes("--yes") || argv.includes("-y"), skipApproval: argv.includes("--skip-approval"), local: argv.includes("--local") };
}

export const SETUP_HELP = `Usage: npx shellmail setup [--yes] [--skip-approval]

Adds ShellMail to the agent apps on this computer (Claude Code, Claude Desktop, Codex, Cursor, VS Code and more),
then asks you to approve your agent once, in your browser.

  --yes            Add ShellMail to every app found, without asking
  --skip-approval  Only add ShellMail to apps; your agent asks for approval the first time it needs an inbox
`;

export function serverCommand(platform: NodeJS.Platform, local: boolean): ServerCommand {
  if (local) return { command: process.execPath, args: [fileURLToPath(new URL("../index.js", import.meta.url))] };
  // Desktop apps on Windows start programs without a shell, and npx there is a .cmd file.
  if (platform === "win32") return { command: "cmd", args: ["/c", "npx", "-y", "shellmail-mcp"] };
  return { command: "npx", args: ["-y", "shellmail-mcp"] };
}

export async function runSetup(opts: SetupOptions, deps: SetupDeps = {}): Promise<number> {
  const env = deps.env ?? defaultEnv();
  const io = deps.io ?? terminalIO();
  const apps = deps.apps ?? APPS;
  const config = deps.config ?? loadConfig();
  const out = io.out;

  out("");
  out("ShellMail setup");
  out("");

  // 1. Find the agent apps on this computer.
  const found: AgentApp[] = [];
  for (const app of apps) if (await app.detect(env)) found.push(app);

  let chosen: AgentApp[] = [];
  if (found.length === 0) {
    out("No supported agent apps were found on this computer.");
    out("To add ShellMail by hand, see https://github.com/aaronbatchelder/shellmail-v2/tree/main/clients/mcp#install");
  } else {
    out("Found these agent apps:");
    found.forEach((a, i) => out(`  ${i + 1}. ${a.name}`));
    out("");
    if (opts.yes) {
      chosen = found;
    } else {
      const answer = (await io.ask("Add ShellMail to all of them? [Y/n, or numbers like 1,3] ")).trim().toLowerCase();
      chosen = pick(answer, found);
      if (chosen.length === 0) out("No apps changed. Run with --yes to add ShellMail to all of them.");
    }
  }

  // 2. Add it.
  const server = serverCommand(env.platform, opts.local);
  const results: Array<{ app: AgentApp; r: InstallResult }> = [];
  for (const app of chosen) {
    let r: InstallResult;
    try {
      r = await app.install(env, server);
    } catch (e) {
      r = { status: "failed", detail: e instanceof Error ? e.message : String(e) };
    }
    results.push({ app, r });
    const mark = r.status === "added" ? "✓ added" : r.status === "already" ? "✓ already set up" : r.status === "manual" ? "→ run this yourself" : "✗ not added";
    out(`  ${mark}: ${app.name}`);
    if (r.status === "manual") out(`      ${r.detail}`);
    if (r.status === "failed") out(`      ${r.detail}`);
  }
  if (chosen.length > 0) out("");

  // 3. Approve, once, here.
  let approvedBy: string | null = null;
  if (!opts.skipApproval) {
    const auth = new Auth(new Api(config.apiUrl, deps.fetch), new Store(config.configDir), config.envToken);
    const r = await approve(auth, io);
    if (r === "failed") return 1;
    approvedBy = r;
  }

  // 4. What next.
  const restart = results.filter((x) => (x.r.status === "added") && x.app.restart).map((x) => x.app.name);
  const anyApp = results.some((x) => x.r.status === "added" || x.r.status === "already");
  if (!anyApp && approvedBy === null) {
    out("Nothing was set up. Run `npx shellmail setup` again when you're ready.");
    out("");
    return results.some((x) => x.r.status === "failed") ? 1 : 0;
  }
  out("You're all set.");
  if (approvedBy) out(`Your agents use the ShellMail account ${approvedBy}.`);
  if (restart.length) out(`Restart ${listOf(restart)} so ${restart.length === 1 ? "it loads" : "they load"} ShellMail.`);
  out("");
  out("Then ask your agent:");
  out('  "Sign up for example.com using a ShellMail inbox."');
  out("");
  return results.some((x) => x.r.status === "failed") ? 1 : 0;
}

function listOf(names: string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function pick(answer: string, found: AgentApp[]): AgentApp[] {
  if (answer === "" || answer === "y" || answer === "yes" || answer === "all") return found;
  if (answer === "n" || answer === "no") return [];
  const picked = new Set<AgentApp>();
  for (const part of answer.split(/[\s,]+/)) {
    const n = Number(part);
    if (Number.isInteger(n) && n >= 1 && n <= found.length) picked.add(found[n - 1]);
  }
  return [...picked];
}

// Returns the masked account on success, "" if already approved before, or "failed".
async function approve(auth: Auth, io: SetupIO): Promise<string | "failed"> {
  const out = io.out;
  let shown = false;
  for (let round = 0; round < 120; round++) {
    let r: Json;
    try {
      r = await auth.waitForApproval(shown ? 30 : 0);
    } catch (e) {
      if (e instanceof ApiFailure) {
        out(`Approval stopped: ${String(e.body.message ?? e.body.error)}`);
        if (e.body.next_step) out(String(e.body.next_step));
        return "failed";
      }
      out(`Could not reach ShellMail: ${e instanceof Error ? e.message : String(e)}`);
      out("Check your connection and run setup again.");
      return "failed";
    }
    if (r.status === "approved") {
      const by = typeof r.approved_by === "string" ? r.approved_by : typeof r.owner === "string" ? r.owner : "";
      if (!shown) out("Your agents are already approved.");
      else out(by ? `✓ Approved as ${by}.` : "✓ Approved.");
      out("");
      return by;
    }
    if (!shown && typeof r.verify_url === "string" && typeof r.user_code === "string") {
      out("Now approve your agent. You do this once.");
      out("");
      out(`  1. Open   ${r.verify_url}`);
      out(`  2. Type   ${r.user_code}`);
      out("  3. Enter your email, open the link we send you, and press Approve.");
      out("");
      await io.openUrl(r.verify_url).catch(() => undefined);
      out("Waiting for you to approve... (Ctrl+C to stop; your agent can ask again later)");
      shown = true;
    } else if (!shown) {
      // Not approved, and nothing to show the human (for example a SHELLMAIL_TOKEN set by hand): say what the server said.
      out(`Not approved yet: ${String(r.next_step ?? r.message ?? r.status)}`);
      return "failed";
    }
  }
  out("Still not approved. Run setup again when you're ready.");
  return "failed";
}

function defaultEnv(): SetupEnv {
  return { home: homedir(), platform: process.platform, path: process.env.PATH ?? "", appData: process.env.APPDATA, run: realRun };
}

function terminalIO(): SetupIO {
  return {
    out: (line) => process.stdout.write(line + "\n"),
    async ask(q) {
      // No one at the keyboard: add nothing rather than guess. --yes is the way to say "all".
      if (!process.stdin.isTTY) return "n";
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(q);
      } finally {
        rl.close();
      }
    },
    async openUrl(url) {
      if (!/^https:\/\/[^\s"'`]+$/.test(url)) return;
      const [cmd, args] =
        process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
      await realRun(cmd, args as string[]);
    },
  };
}
