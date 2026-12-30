import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/store.js";
import { VERSION } from "../src/config.js";
import { API, APPROVED_REPLY, PENDING_REPLY, START_REPLY, connect, fakeApi, type Harness } from "./helpers.js";

const mode = async (p: string) => (await stat(p)).mode & 0o777;
const exists = (p: string) => stat(p).then(() => true, () => false);
const INBOX = { status: 201, body: { inbox_id: "ibx_aaaaaaaaaaaaaaaa", address: "abc@shellmail.test", for_domain: "github.com", expires_at: "x", created_at: "y" } };

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

describe("first run with no token", () => {
  it("starts a session, shows the approval link and keeps every secret out of the result", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY });
    h = await connect(api.fetch);
    const r = await h.call("create_inbox", { for: "github.com" });

    expect(r.isError).toBe(false);
    expect(r.json.status).toBe("approval_needed");
    expect(r.json.verify_url).toBe(`${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`);
    expect(r.json.user_code).toBe("WXYZ-BCDF");
    expect(String(r.json.message)).toContain(`${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`);
    // The page never shows the code: the human types it, so it goes only to the agent's own human.
    expect(String(r.json.message)).toContain("type the code WXYZ-BCDF");
    expect(String(r.json.message)).toContain("only to your own human");
    expect(String(r.json.next_step)).toContain("wait_for_approval");
    expect(r.json.demo_inbox).toMatchObject({ inbox_id: "ibx_demoaaaaaaaaaaaa", address: "x@try.test" });
    expect(r.text).not.toContain("sms_");
    expect(r.text).not.toContain("sma_");

    expect(api.count("POST /v2/start")).toBe(1);
    expect(api.calls[0].body).toEqual({ client: `mcp/${VERSION}` });
    expect(api.count("POST /v2/inboxes")).toBe(0);
  });

  it("stores the pending session in a user-only file, and no token yet", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY });
    h = await connect(api.fetch);
    await h.call("create_inbox", { for: "github.com" });
    const session = join(h.configDir, "session.json");
    expect(await mode(h.configDir)).toBe(0o700);
    expect(await mode(session)).toBe(0o600);
    expect(JSON.parse(await readFile(session, "utf8"))).toMatchObject({ session_secret: START_REPLY.body.session_secret, api_url: API });
    expect(await exists(join(h.configDir, "token"))).toBe(false);
  });

  it("wait_for_approval polls until approved, then stores the token 0600 and uses it", async () => {
    const api = fakeApi({
      "POST /v2/start": START_REPLY,
      "POST /v2/start/poll": [PENDING_REPLY, APPROVED_REPLY],
      "POST /v2/inboxes": INBOX,
    });
    h = await connect(api.fetch);
    await h.call("create_inbox", { for: "github.com" });

    const pending = await h.call("wait_for_approval", { wait_seconds: 20 });
    expect(pending.isError).toBe(false);
    expect(pending.json).toMatchObject({ status: "pending", verify_url: `${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`, user_code: "WXYZ-BCDF" });
    const poll = api.calls.find((c) => c.path === "/v2/start/poll")!;
    expect(poll.body).toEqual({ session_secret: START_REPLY.body.session_secret, wait: 20 });

    const approved = await h.call("wait_for_approval");
    expect(approved.json).toMatchObject({ status: "approved", approved_by: "a•••@example.com" });
    expect(String(approved.json.message)).toContain("a•••@example.com");
    expect(approved.text).not.toContain("sma_");

    const tokenPath = join(h.configDir, "token");
    expect(await mode(tokenPath)).toBe(0o600);
    expect((await readFile(tokenPath, "utf8")).trim()).toBe("sma_demotoken");
    expect(await exists(join(h.configDir, "session.json"))).toBe(false);

    const inbox = await h.call("create_inbox", { for: "github.com" });
    expect(inbox.json.inbox_id).toBe("ibx_aaaaaaaaaaaaaaaa");
    const create = api.calls.find((c) => c.path === "/v2/inboxes")!;
    expect(create.headers.authorization).toBe("Bearer sma_demotoken");
    expect(api.count("POST /v2/start")).toBe(1);
    expect(api.count("POST /v2/start/poll")).toBe(2);
  });

  it("notices approval on an ordinary call and tells the agent who approved", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY, "POST /v2/start/poll": APPROVED_REPLY, "POST /v2/inboxes": INBOX });
    h = await connect(api.fetch);
    await h.call("create_inbox", { for: "github.com" });
    const r = await h.call("create_inbox", { for: "github.com" });
    expect(r.isError).toBe(false);
    expect(r.json.inbox_id).toBe("ibx_aaaaaaaaaaaaaaaa");
    expect(String(r.json.notice)).toContain("a•••@example.com");
    expect(api.calls.find((c) => c.path === "/v2/start/poll")!.body).toMatchObject({ wait: 0 });
  });

  it("uses the demo token before approval and passes the server's claim_required through", async () => {
    const claim = { error: "claim_required", message: "Not approved yet.", next_step: `Ask your human to open ${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e and approve this agent.`, verify_url: `${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e` };
    const api = fakeApi({
      "POST /v2/start": START_REPLY,
      "POST /v2/start/poll": PENDING_REPLY,
      "POST /v2/inboxes": { status: 403, body: claim },
      "GET /v2/inboxes": { status: 200, body: { inboxes: [{ inbox_id: "ibx_demoaaaaaaaaaaaa" }] } },
    });
    h = await connect(api.fetch);
    const first = await h.call("list_inboxes");
    // The first call of a first run also carries the approval link.
    expect(first.json.inboxes).toHaveLength(1);
    expect((first.json.first_run as Record<string, unknown>).verify_url).toBe(`${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`);
    expect(api.calls.find((c) => c.path === "/v2/inboxes")!.headers.authorization).toBe("Bearer sma_demotoken");

    const r = await h.call("create_inbox", { for: "github.com" });
    expect(r.isError).toBe(true);
    expect(r.json).toEqual(claim);
  });

  it("without a demo inbox, says approval is pending and names the link", async () => {
    const api = fakeApi({ "POST /v2/start": { status: 201, body: { ...START_REPLY.body, demo: null } }, "POST /v2/start/poll": PENDING_REPLY });
    h = await connect(api.fetch);
    const start = await h.call("create_inbox", { for: "github.com" });
    expect(start.json.demo_inbox).toBeNull();
    const r = await h.call("wait_for_code", { inbox_id: "ibx_aaaaaaaaaaaaaaaa" });
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ error: "approval_pending", verify_url: `${API}/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e`, user_code: "WXYZ-BCDF" });
    expect(String(r.json.next_step)).toContain("type the code WXYZ-BCDF");
    expect(String(r.json.next_step)).toContain("wait_for_approval");
    expect(api.count("GET /v2/inboxes/ibx_aaaaaaaaaaaaaaaa/code")).toBe(0);
  });

  it("send_demo_code works on the very first call and carries the approval link", async () => {
    const api = fakeApi({
      "POST /v2/start": START_REPLY,
      "POST /v2/demo/send": { status: 202, body: { status: "sent", inbox_id: "ibx_demoaaaaaaaaaaaa", next_step: "Call wait_for_code on ibx_demoaaaaaaaaaaaa." } },
    });
    h = await connect(api.fetch);
    const r = await h.call("send_demo_code");
    expect(r.isError).toBe(false);
    expect(r.json.status).toBe("sent");
    expect((r.json.first_run as Record<string, unknown>).user_code).toBe("WXYZ-BCDF");
    expect(r.text).not.toContain("sms_");
  });

  it("a denied session is forgotten, its error passed through, and the next call starts over", async () => {
    const denied = { error: "session_denied", message: "The human denied this session.", next_step: "Start a new session (POST /v2/start)." };
    const api = fakeApi({ "POST /v2/start": START_REPLY, "POST /v2/start/poll": { status: 410, body: denied } });
    h = await connect(api.fetch);
    await h.call("create_inbox", { for: "github.com" });
    const r = await h.call("wait_for_approval");
    expect(r.isError).toBe(true);
    expect(r.json).toEqual(denied);
    // Denied is final: the token is not looked up.
    expect(api.count("GET /v2/me")).toBe(0);
    expect(await exists(join(h.configDir, "session.json"))).toBe(false);

    const again = await h.call("wait_for_approval");
    expect(again.json.status).toBe("approval_needed");
    expect(api.count("POST /v2/start")).toBe(2);
  });

  describe("an expired session asks GET /v2/me before forgetting anything", () => {
    const expired = { error: "session_expired", message: "This session has expired, or does not exist.", next_step: "Start a new session (POST /v2/start)." };

    it("keeps the token when the server says it was approved", async () => {
      const api = fakeApi({
        "POST /v2/start": START_REPLY,
        "POST /v2/start/poll": { status: 410, body: expired },
        "GET /v2/me": { status: 200, body: { status: "approved", claimed: true, profile: "sandbox", owner: "a•••@example.com" } },
      });
      h = await connect(api.fetch);
      await h.call("create_inbox", { for: "github.com" });
      const r = await h.call("wait_for_approval");
      expect(r.isError).toBe(false);
      expect(r.json).toMatchObject({ status: "approved", approved_by: "a•••@example.com" });
      expect(api.calls.find((c) => c.path === "/v2/me")!.headers.authorization).toBe("Bearer sma_demotoken");
      expect((await readFile(join(h.configDir, "token"), "utf8")).trim()).toBe("sma_demotoken");
      expect(await exists(join(h.configDir, "session.json"))).toBe(false);
    });

    it("forgets the session when the token is dead", async () => {
      const api = fakeApi({
        "POST /v2/start": START_REPLY,
        "POST /v2/start/poll": { status: 410, body: expired },
        "GET /v2/me": { status: 401, body: { error: "unauthorized", message: "m", next_step: "n" } },
      });
      h = await connect(api.fetch);
      await h.call("create_inbox", { for: "github.com" });
      const r = await h.call("wait_for_approval");
      expect(r).toMatchObject({ isError: true, json: expired });
      expect(await exists(join(h.configDir, "session.json"))).toBe(false);
      expect(await exists(join(h.configDir, "token"))).toBe(false);
    });

    it("keeps everything when the server cannot be asked", async () => {
      const api = fakeApi({
        "POST /v2/start": START_REPLY,
        "POST /v2/start/poll": { status: 410, body: expired },
        "GET /v2/me": { status: 503, body: { error: "internal_error", message: "m", next_step: "n" } },
      });
      h = await connect(api.fetch);
      await h.call("create_inbox", { for: "github.com" });
      const r = await h.call("wait_for_approval");
      expect(r).toMatchObject({ isError: true, json: expired });
      expect(await exists(join(h.configDir, "session.json"))).toBe(true);
    });

    it("without a demo token there is nothing to ask, so the session is forgotten", async () => {
      const api = fakeApi({ "POST /v2/start": { status: 201, body: { ...START_REPLY.body, demo: null } }, "POST /v2/start/poll": { status: 410, body: expired } });
      h = await connect(api.fetch);
      await h.call("create_inbox", { for: "github.com" });
      expect(await h.call("wait_for_approval")).toMatchObject({ isError: true, json: expired });
      expect(api.count("GET /v2/me")).toBe(0);
      expect(await exists(join(h.configDir, "session.json"))).toBe(false);
    });
  });

  it("send_demo_code without a demo inbox says so, as a normal result, without calling the API", async () => {
    const api = fakeApi({ "POST /v2/start": { status: 201, body: { ...START_REPLY.body, demo: null } }, "POST /v2/start/poll": PENDING_REPLY });
    h = await connect(api.fetch);
    await h.call("create_inbox", { for: "github.com" });
    const r = await h.call("send_demo_code");
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ status: "no_demo" });
    expect(String(r.json.next_step)).toContain("wait_for_approval");
    expect(api.count("POST /v2/demo/send")).toBe(0);
  });

  it("passes start errors through unchanged", async () => {
    const busy = { error: "start_busy", message: "Too many agents are starting right now.", next_step: "Wait up to 60 minutes and POST /v2/start again." };
    const api = fakeApi({ "POST /v2/start": { status: 503, body: busy } });
    h = await connect(api.fetch);
    const r = await h.call("create_inbox", { for: "github.com" });
    expect(r.isError).toBe(true);
    expect(r.json).toEqual(busy);
  });

  it("starts only one session when tools are called at once", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY, "GET /v2/inboxes": { status: 200, body: { inboxes: [] } } });
    h = await connect(api.fetch);
    await Promise.all([h.call("create_inbox", { for: "github.com" }), h.call("list_inboxes"), h.call("wait_for_approval")]);
    expect(api.count("POST /v2/start")).toBe(1);
  });

  it("drops a session started against a different server", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY });
    h = await connect(api.fetch);
    await mkdir(h.configDir, { recursive: true });
    await writeFile(join(h.configDir, "session.json"), JSON.stringify({ ...START_REPLY.body, api_url: "https://other.test" }));
    await h.call("create_inbox", { for: "github.com" });
    expect(api.count("POST /v2/start/poll")).toBe(0);
    expect(api.count("POST /v2/start")).toBe(1);
  });
});

describe("token sources", () => {
  it("SHELLMAIL_TOKEN wins over a stored token and nothing is started or written", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellmail-mcp-env-"));
    const configDir = join(root, "shellmail");
    await mkdir(configDir);
    await writeFile(join(configDir, "token"), "sma_fromfile\n", { mode: 0o600 });
    const api = fakeApi({ "POST /v2/inboxes": INBOX });
    h = await connect(api.fetch, { envToken: "sma_fromenv", configDir });
    const r = await h.call("create_inbox", { for: "github.com" });
    expect(r.isError).toBe(false);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].headers.authorization).toBe("Bearer sma_fromenv");
    expect(await exists(join(configDir, "session.json"))).toBe(false);
    await rm(root, { recursive: true, force: true });
  });

  it("a ShellMail v1 token in SHELLMAIL_TOKEN is refused with a clear next step, never sent", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellmail-mcp-v1-"));
    const configDir = join(root, "shellmail");
    const api = fakeApi({ "POST /v2/inboxes": INBOX });
    h = await connect(api.fetch, { envToken: `sm_${"a1".repeat(32)}`, configDir });
    for (const [tool, args] of [["create_inbox", { for: "github.com" }], ["wait_for_approval", {}]] as const) {
      const r = await h.call(tool, args);
      expect(r.isError).toBe(true);
      expect(r.json.error).toBe("shellmail_v1_token");
      expect(String(r.json.next_step)).toContain("shellmail-mcp@1");
    }
    expect(api.calls).toHaveLength(0);
    expect(await exists(join(configDir, "session.json"))).toBe(false);
    await rm(root, { recursive: true, force: true });
  });

  it("uses a stored token without starting a session", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellmail-mcp-file-"));
    const configDir = join(root, "shellmail");
    await mkdir(configDir);
    await writeFile(join(configDir, "token"), "sma_fromfile\n", { mode: 0o600 });
    const api = fakeApi({ "GET /v2/inboxes": { status: 200, body: { inboxes: [] } } });
    h = await connect(api.fetch, { configDir });
    await h.call("list_inboxes");
    expect(api.calls.map((c) => c.path)).toEqual(["/v2/inboxes"]);
    expect(api.calls[0].headers.authorization).toBe("Bearer sma_fromfile");
    await rm(root, { recursive: true, force: true });
  });

  it("removes a stored token the server refuses, passing the error on unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellmail-mcp-dead-"));
    const configDir = join(root, "shellmail");
    await mkdir(configDir);
    await writeFile(join(configDir, "token"), "sma_revoked\n", { mode: 0o600 });
    const unauthorized = { error: "unauthorized", message: "Missing or invalid credentials.", next_step: "Send Authorization: Bearer <token>." };
    const api = fakeApi({ "GET /v2/inboxes": { status: 401, body: unauthorized } });
    h = await connect(api.fetch, { configDir });
    const r = await h.call("list_inboxes");
    expect(r.isError).toBe(true);
    expect(r.json).toEqual(unauthorized);
    expect(await exists(join(configDir, "token"))).toBe(false);
    await rm(root, { recursive: true, force: true });
  });

  it("an env token the server refuses is never touched on disk", async () => {
    const unauthorized = { error: "unauthorized", message: "Missing or invalid credentials.", next_step: "Send Authorization: Bearer <token>." };
    const api = fakeApi({ "GET /v2/inboxes": { status: 401, body: unauthorized } });
    h = await connect(api.fetch, { envToken: "sma_bad" });
    const r = await h.call("list_inboxes");
    expect(r.json).toEqual(unauthorized);
  });

  it("replaces a token file others could read with a 0600 one, and tightens its folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellmail-mcp-perm-"));
    const dir = join(root, "shellmail");
    await mkdir(dir, { mode: 0o755 });
    await writeFile(join(dir, "token"), "sma_old\n", { mode: 0o644 });
    const store = new Store(dir);
    await store.writeToken("sma_new");
    expect(await mode(join(dir, "token"))).toBe(0o600);
    expect(await mode(dir)).toBe(0o700);
    expect(await store.readToken()).toBe("sma_new");
    await rm(root, { recursive: true, force: true });
  });
});
