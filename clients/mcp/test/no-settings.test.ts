// Directory build checks (Glama and others) start the server with no settings at all and call tools/list.
// With no SHELLMAIL_TOKEN, no config file and no network, the server must start, answer initialize and
// tools/list, and touch neither the network nor the disk until a tool is called.
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { VERSION } from "../src/config.js";
import { createServer } from "../src/server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOOLS = ["create_inbox", "delete_inbox", "list_emails", "list_inboxes", "send_demo_code", "wait_for_approval", "wait_for_code", "wait_for_email"];

let home: string;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const c of cleanups.splice(0)) await c();
});

async function emptyHome(): Promise<string> {
  home = await mkdtemp(join(tmpdir(), "shellmail-mcp-home-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  return home;
}

// What every tool must offer an agent: when to use it, and a description on each input.
function checkTools(tools: Tool[]) {
  expect(tools.map((t) => t.name).sort()).toEqual(TOOLS);
  for (const t of tools) {
    expect(t.title, t.name).toBeTruthy();
    expect(t.description!.length, t.name).toBeGreaterThan(80);
    expect(t.description, t.name).toMatch(/Use this/);
    expect(t.inputSchema.type).toBe("object");
    for (const [prop, schema] of Object.entries(t.inputSchema.properties ?? {})) {
      expect((schema as { description?: string }).description, `${t.name}.${prop}`).toBeTruthy();
    }
  }
  // `for` is required on create_inbox (null only with any_sender: true), and only there.
  for (const t of tools) if (t.name !== "create_inbox") expect(t.inputSchema.required ?? [], t.name).not.toContain("for");
  const create = tools.find((t) => t.name === "create_inbox")!;
  expect(create.inputSchema.required).toContain("for");
  expect(create.description).toContain("`for` is required");
  expect((create.inputSchema.properties!.for as { description: string }).description).toMatch(/^Required\./);
}

describe("with no settings (in process)", () => {
  it("answers initialize and tools/list without network or disk, and only reaches out when a tool is called", async () => {
    const dir = await emptyHome();
    for (const k of ["SHELLMAIL_TOKEN", "SHELLMAIL_API_URL", "SHELLMAIL_CONFIG_DIR"]) vi.stubEnv(k, "");
    vi.stubEnv("HOME", dir);
    vi.stubEnv("XDG_CONFIG_HOME", "");
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetch);

    const server = createServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "directory-check", version: "0" });
    await client.connect(clientSide);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    expect(client.getServerVersion()).toEqual({ name: "shellmail", version: VERSION });
    expect(client.getInstructions()).toContain("create_inbox");
    checkTools((await client.listTools()).tools);
    expect(fetch).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);

    // The first tool call is the first network use. Unreachable: an error with a next step, not a crash.
    const r = await client.callTool({ name: "create_inbox", arguments: { for: "github.com" } });
    expect(fetch).toHaveBeenCalled();
    expect(String(fetch.mock.calls[0]?.[0])).toBe("https://api.shellmail.ai/v2/start");
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content as { text: string }[])[0].text)).toMatchObject({ error: "network_error" });
  });
});

describe("with no settings (the built server, over stdio)", () => {
  beforeAll(async () => {
    await promisify(execFile)(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.build.json"], { cwd: ROOT });
  }, 120_000);

  it("starts from a bare environment, lists its tools and never touches the network", async () => {
    const dir = await emptyHome();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", join(ROOT, "test/fixtures/no-network.mjs"), join(ROOT, "dist/index.js")],
      // Only what a process needs to run: no SHELLMAIL_* and an empty home with no config.
      env: { PATH: process.env.PATH ?? "", HOME: dir },
      cwd: dir,
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (d) => (stderr += String(d)));
    const client = new Client({ name: "directory-check", version: "0" });
    await client.connect(transport);
    cleanups.push(() => client.close());

    expect(client.getServerVersion()).toEqual({ name: "shellmail", version: VERSION });
    checkTools((await client.listTools()).tools);
    await client.ping();

    expect(stderr).not.toContain("NETWORK_USED");
    expect(stderr).toBe("");
    expect(await readdir(dir)).toEqual([]);
  }, 30_000);
});
