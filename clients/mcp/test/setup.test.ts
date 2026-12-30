// `shellmail setup`: finds apps, adds ShellMail without breaking their configs, and runs the one-time approval.
// Everything happens in a temporary home folder with fake app programs; no real app or network is touched.
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { APPS, mergeJsonServer, type SetupEnv } from "../src/setup/clients.js";
import { runSetup, serverCommand, parseSetupArgs, type SetupIO } from "../src/setup/run.js";
import { API, APPROVED_REPLY, PENDING_REPLY, START_REPLY, fakeApi } from "./helpers.js";

const NPX = { command: "npx", args: ["-y", "shellmail-mcp"] };
let root: string;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function home(): Promise<{ env: SetupEnv; runs: Array<{ file: string; args: string[] }>; bin: string }> {
  root = await mkdtemp(join(tmpdir(), "shellmail-setup-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  const runs: Array<{ file: string; args: string[] }> = [];
  const env: SetupEnv = {
    home: join(root, "home"),
    platform: "darwin",
    path: bin,
    appData: undefined,
    run: async (file, args) => {
      runs.push({ file, args });
      return { ok: true, output: "" };
    },
  };
  await mkdir(env.home);
  return { env, runs, bin };
}

async function fakeBin(bin: string, name: string) {
  await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

function io(answers: string[] = []): SetupIO & { lines: string[]; opened: string[] } {
  const lines: string[] = [];
  const opened: string[] = [];
  return {
    lines,
    opened,
    out: (l) => lines.push(l),
    ask: async () => answers.shift() ?? "",
    openUrl: async (u) => {
      opened.push(u);
    },
  };
}

const config = (dir: string) => ({ apiUrl: API, envToken: null, configDir: dir });

describe("finding and adding apps", () => {
  it("offers only apps that look installed, and runs each app's own mcp add command", async () => {
    const { env, runs, bin } = await home();
    await fakeBin(bin, "claude");
    await fakeBin(bin, "codex");
    const t = io(["y"]);
    const code = await runSetup({ yes: false, skipApproval: true, local: false }, { env, io: t, config: config(join(root, "cfg")) });
    expect(code).toBe(0);
    expect(t.lines.join("\n")).toContain("1. Claude Code");
    expect(t.lines.join("\n")).not.toContain("Cursor");
    expect(runs).toEqual([
      { file: join(bin, "claude"), args: ["mcp", "add", "shellmail", "--scope", "user", "--", "npx", "-y", "shellmail-mcp"] },
      { file: join(bin, "codex"), args: ["mcp", "add", "shellmail", "--", "npx", "-y", "shellmail-mcp"] },
    ]);
  });

  it("adds only the numbers the person picks, and nothing on 'n'", async () => {
    const { env, runs, bin } = await home();
    for (const b of ["claude", "codex", "amp"]) await fakeBin(bin, b);
    await runSetup({ yes: false, skipApproval: true, local: false }, { env, io: io(["1,3"]), config: config(join(root, "cfg")) });
    expect(runs.map((r) => r.file.split("/").pop())).toEqual(["claude", "amp"]);
    runs.length = 0;
    const t = io(["n"]);
    await runSetup({ yes: false, skipApproval: true, local: false }, { env, io: t, config: config(join(root, "cfg")) });
    expect(runs).toHaveLength(0);
    expect(t.lines.join("\n")).toContain("No apps changed");
  });

  it("merges into an existing JSON config, keeps the other servers and settings, and leaves a backup", async () => {
    const { env } = await home();
    const file = join(env.home, ".cursor", "mcp.json");
    await mkdir(join(env.home, ".cursor"));
    const before = { mcpServers: { other: { command: "x" } }, theme: "dark" };
    await writeFile(file, JSON.stringify(before));
    const cursor = APPS.find((a) => a.id === "cursor")!;
    expect(await cursor.detect(env)).toBe(true);
    const r = await cursor.install(env, NPX);
    expect(r.status).toBe("added");
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(after).toEqual({ mcpServers: { other: { command: "x" }, shellmail: NPX }, theme: "dark" });
    expect(JSON.parse(await readFile(`${file}.bak`, "utf8"))).toEqual(before);
    expect((await cursor.install(env, NPX)).status).toBe("already");
  });

  it("creates Claude Desktop's config when the app is installed but has none yet", async () => {
    const { env } = await home();
    const dir = join(env.home, "Library", "Application Support", "Claude");
    await mkdir(dir, { recursive: true });
    const desktop = APPS.find((a) => a.id === "claude-desktop")!;
    expect(await desktop.detect(env)).toBe(true);
    expect((await desktop.install(env, NPX)).status).toBe("added");
    expect(JSON.parse(await readFile(join(dir, "claude_desktop_config.json"), "utf8"))).toEqual({ mcpServers: { shellmail: NPX } });
  });

  it("never rewrites a config it cannot parse", async () => {
    const { env } = await home();
    const file = join(env.home, "x.json");
    const text = '{ // a comment\n "mcpServers": {} }';
    await writeFile(file, text);
    const r = await mergeJsonServer(file, "mcpServers", NPX);
    expect(r.status).toBe("failed");
    expect(await readFile(file, "utf8")).toBe(text);
    await writeFile(file, JSON.stringify({ mcpServers: [] }));
    expect((await mergeJsonServer(file, "mcpServers", NPX)).status).toBe("failed");
  });

  it("on Windows hands over the command for .cmd programs instead of running them through a shell", async () => {
    const { env, runs, bin } = await home();
    await writeFile(join(bin, "code.cmd"), "", { mode: 0o755 });
    env.platform = "win32";
    const vscode = APPS.find((a) => a.id === "vscode")!;
    const r = await vscode.install(env, serverCommand("win32", false));
    expect(r.status).toBe("manual");
    expect(r.detail).toContain("code --add-mcp");
    expect(runs).toHaveLength(0);
    expect(serverCommand("win32", false)).toEqual({ command: "cmd", args: ["/c", "npx", "-y", "shellmail-mcp"] });
  });

  it("reports an app's own failure without stopping the others", async () => {
    const { env, bin } = await home();
    await fakeBin(bin, "claude");
    await fakeBin(bin, "amp");
    env.run = async (file) => (file.endsWith("claude") ? { ok: false, output: "boom: something broke" } : { ok: true, output: "" });
    const t = io();
    const code = await runSetup({ yes: true, skipApproval: true, local: false }, { env, io: t, config: config(join(root, "cfg")) });
    expect(code).toBe(1);
    expect(t.lines.join("\n")).toMatch(/✗ not added: Claude Code[\s\S]*boom[\s\S]*✓ added: Amp/);
  });
});

describe("approval in the terminal", () => {
  it("shows the link and code, opens the browser, waits, and saves the token for every app", async () => {
    const { env } = await home();
    const cfg = join(root, "cfg");
    const api = fakeApi({ "POST /v2/start": START_REPLY, "POST /v2/start/poll": [PENDING_REPLY, PENDING_REPLY, APPROVED_REPLY] });
    const t = io();
    const code = await runSetup({ yes: true, skipApproval: false, local: false }, { env, io: t, fetch: api.fetch, config: config(cfg) });
    expect(code).toBe(0);
    const text = t.lines.join("\n");
    expect(text).toContain(`Open   ${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`);
    expect(text).toContain("Type   WXYZ-BCDF");
    expect(text).toContain("✓ Approved as a•••@example.com");
    expect(t.opened).toEqual([`${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`]);
    expect(api.count("POST /v2/start")).toBe(1);
    expect((await readFile(join(cfg, "token"), "utf8")).trim()).toBe("sma_demotoken");
    expect((await stat(join(cfg, "token"))).mode & 0o777).toBe(0o600);
  });

  it("says so when the agent is already approved, without starting anything", async () => {
    const { env } = await home();
    const cfg = join(root, "cfg");
    await mkdir(cfg, { recursive: true });
    await writeFile(join(cfg, "token"), "sma_have\n", { mode: 0o600 });
    const api = fakeApi({ "GET /v2/me": { status: 200, body: { status: "approved", owner: "a•••@example.com" } } });
    const t = io();
    expect(await runSetup({ yes: true, skipApproval: false, local: false }, { env, io: t, fetch: api.fetch, config: config(cfg) })).toBe(0);
    expect(t.lines.join("\n")).toContain("already approved");
    expect(api.count("POST /v2/start")).toBe(0);
  });

  it("stops with the server's message when the human denies", async () => {
    const { env } = await home();
    const denied = { status: 410, body: { error: "session_denied", message: "The human denied this session.", next_step: "Ask your human." } };
    const api = fakeApi({ "POST /v2/start": START_REPLY, "POST /v2/start/poll": [PENDING_REPLY, denied] });
    const t = io();
    expect(await runSetup({ yes: true, skipApproval: false, local: false }, { env, io: t, fetch: api.fetch, config: config(join(root, "cfg")) })).toBe(1);
    expect(t.lines.join("\n")).toContain("The human denied this session.");
  });
});

describe("arguments", () => {
  it("parses flags", () => {
    expect(parseSetupArgs(["--yes", "--skip-approval"])).toEqual({ yes: true, skipApproval: true, local: false });
    expect(parseSetupArgs(["-h"])).toEqual({ help: true });
  });
});
