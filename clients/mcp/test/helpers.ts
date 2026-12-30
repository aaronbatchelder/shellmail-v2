import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";

export const API = "https://api.test";

export interface Seen {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

export type Reply = { status: number; body?: unknown; raw?: string } | ((req: Seen) => { status: number; body?: unknown; raw?: string });

// A fake ShellMail API. Each route answers with its replies in order; the last one repeats.
export function fakeApi(routes: Record<string, Reply | Reply[]>) {
  const calls: Seen[] = [];
  const used: Record<string, number> = {};
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const req: Seen = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    };
    calls.push(req);
    const key = `${req.method} ${req.path}`;
    const entry = routes[key];
    if (!entry) return new Response(JSON.stringify({ error: "not_found", message: "No such endpoint.", next_step: "x" }), { status: 404 });
    const list = Array.isArray(entry) ? entry : [entry];
    const n = used[key] ?? 0;
    used[key] = n + 1;
    const r = list[Math.min(n, list.length - 1)];
    const out = typeof r === "function" ? r(req) : r;
    return new Response(out.raw ?? JSON.stringify(out.body ?? {}), { status: out.status, headers: { "Content-Type": "application/json" } });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, count: (key: string) => calls.filter((c) => `${c.method} ${c.path}` === key).length };
}

export interface Harness {
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; json: Record<string, unknown>; text: string }>;
  client: Client;
  configDir: string;
  close: () => Promise<void>;
}

export async function connect(fetch: typeof globalThis.fetch, opts: { envToken?: string | null; configDir?: string; apiUrl?: string } = {}): Promise<Harness> {
  const root = opts.configDir ? null : await mkdtemp(join(tmpdir(), "shellmail-mcp-test-"));
  const configDir = opts.configDir ?? join(root!, "shellmail");
  const server = createServer({ config: { apiUrl: opts.apiUrl ?? API, envToken: opts.envToken ?? null, configDir }, fetch });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return {
    client,
    configDir,
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as { type: string; text: string }[])[0]?.text ?? "";
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text);
      } catch {
        json = {};
      }
      return { isError: r.isError === true, json, text };
    },
    close: async () => {
      await client.close();
      await server.close();
      if (root) await rm(root, { recursive: true, force: true });
    },
  };
}

export const START_REPLY = {
  status: 201,
  body: {
    session_secret: "sms_abcdefghijklmnopqrstuvwxyz234567",
    user_code: "WXYZ-BCDF",
    verify_url: `${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`,
    expires_at: "2026-12-30T00:00:00.000Z",
    poll_interval_s: 2,
    demo: { agent_token: "sma_demotoken", inbox_id: "ibx_demoaaaaaaaaaaaa", address: "x@try.test", expires_at: "2026-12-27T01:00:00.000Z" },
    message: "Ask your human to open verify_url ...",
  },
};

export const APPROVED_REPLY = {
  status: 200,
  body: { status: "approved", agent_token: "sma_demotoken", profile: "sandbox", approved_by: "a•••@example.com", message: "Approved by a•••@example.com." },
};

export const PENDING_REPLY = { status: 200, body: { status: "pending", expires_at: "2026-12-30T00:00:00.000Z", verify_url: `${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`, poll_interval_s: 2 } };
