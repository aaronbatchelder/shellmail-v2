import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { CLIENT_ID, DEFAULT_API_URL, VERSION, loadConfig } from "../src/config.js";
import { connect, fakeApi, type Harness } from "./helpers.js";

const TOKEN = "sma_testtoken";
const IBX = "ibx_aaaaaaaaaaaaaaaa";
const err = (error: string, extra: Record<string, unknown> = {}) => ({ ...extra, error, message: `${error} happened.`, next_step: `Do the ${error} thing.` });

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

async function withToken(routes: Parameters<typeof fakeApi>[0]) {
  const api = fakeApi(routes);
  h = await connect(api.fetch, { envToken: TOKEN });
  return api;
}

describe("tools list", () => {
  it("offers the Sandbox tools and the first-run helpers, each saying what the agent sees", async () => {
    await withToken({});
    const { tools } = await h!.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["create_inbox", "delete_inbox", "list_emails", "list_inboxes", "send_demo_code", "wait_for_approval", "wait_for_code", "wait_for_email"].sort(),
    );
    for (const name of ["create_inbox", "wait_for_code", "wait_for_email", "list_emails"]) {
      expect(tools.find((t) => t.name === name)!.description).toContain("never an email body");
    }
    expect(tools.find((t) => t.name === "delete_inbox")!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "wait_for_code")!.annotations?.readOnlyHint).toBe(true);
    // No tool takes a token, a base URL or a profile.
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as { properties?: object }).properties ?? {});
      expect(props.filter((p) => /token|url|profile/.test(p))).toEqual([]);
    }
  });
});

describe("each tool", () => {
  it("create_inbox: sends for and ttl, returns the inbox", async () => {
    const inbox = { inbox_id: IBX, address: "abc@shellmail.test", for_domain: "github.com", expires_at: "x", created_at: "y" };
    const api = await withToken({ "POST /v2/inboxes": { status: 201, body: inbox } });
    const r = await h!.call("create_inbox", { for: "github.com", ttl: "2h" });
    expect(r).toMatchObject({ isError: false, json: inbox });
    expect(api.calls[0].body).toEqual({ for: "github.com", ttl: "2h" });
    expect(api.calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("create_inbox: passes site_cap_reached through, next_step and retry_after_s included", async () => {
    const body = err("site_cap_reached", { retry_after_s: 86400 });
    await withToken({ "POST /v2/inboxes": { status: 429, body } });
    const r = await h!.call("create_inbox", { for: "github.com" });
    expect(r).toMatchObject({ isError: true, json: body });
    expect(r.json.next_step).toBe("Do the site_cap_reached thing.");
  });

  it("create_inbox: passes site_opted_out through, so the agent sees the next_step to ask its human", async () => {
    const body = {
      error: "site_opted_out",
      message: "acme.com has asked not to receive ShellMail addresses, so ShellMail does not create inboxes for it.",
      next_step: "Do not use ShellMail for this site. Ask your human to sign up with their own email address instead.",
    };
    await withToken({ "POST /v2/inboxes": { status: 403, body } });
    const r = await h!.call("create_inbox", { for: "acme.com" });
    expect(r).toMatchObject({ isError: true, json: body });
    const { tools } = await h!.client.listTools();
    expect(tools.find((t) => t.name === "create_inbox")!.description).toContain("site_opted_out");
  });

  it("create_inbox: keeps a success's warning, and the tool description says to read it", async () => {
    const inbox = { inbox_id: IBX, address: "abc@shellmail.test", for_domain: "acme.com", warning: "acme.com may be refusing ShellMail addresses." };
    await withToken({ "POST /v2/inboxes": { status: 201, body: inbox } });
    const r = await h!.call("create_inbox", { for: "acme.com" });
    expect(r).toMatchObject({ isError: false, json: inbox });
    const { tools } = await h!.client.listTools();
    expect(tools.find((t) => t.name === "create_inbox")!.description).toMatch(/`warning`/);
  });

  it("create_inbox: passes inbox_cap_reached through with its next step", async () => {
    await withToken({ "POST /v2/inboxes": { status: 429, body: err("inbox_cap_reached") } });
    expect(await h!.call("create_inbox", { for: "github.com" })).toMatchObject({ isError: true, json: err("inbox_cap_reached") });
  });

  it("create_inbox: sends keep, which site_cap_reached suggests for a site the agent comes back to", async () => {
    const api = await withToken({ "POST /v2/inboxes": { status: 201, body: { inbox_id: IBX } } });
    await h!.call("create_inbox", { for: "github.com", keep: true });
    expect(api.calls[0]!.body).toEqual({ for: "github.com", keep: true });
    const { tools } = await h!.client.listTools();
    const t = tools.find((x) => x.name === "create_inbox")!;
    expect(t.description).toMatch(/reuse/i);
    expect(t.description).toMatch(/next_step/);
  });

  it("create_inbox: `for` is required, and any_sender is an explicit, discouraged opt-out", async () => {
    const api = await withToken({ "POST /v2/inboxes": { status: 201, body: { inbox_id: IBX } } });
    const { tools } = await h!.client.listTools();
    const schema = tools.find((t) => t.name === "create_inbox")!.inputSchema as { required?: string[]; properties: Record<string, { description?: string }> };
    expect(schema.required).toContain("for");
    expect(schema.properties.any_sender!.description).toMatch(/discouraged/i);
    const missing = await h!.client.callTool({ name: "create_inbox", arguments: {} }).catch(() => ({ isError: true }));
    expect(missing.isError).toBe(true);
    expect(api.calls).toHaveLength(0);
    await h!.call("create_inbox", { for: null, any_sender: true });
    expect(api.calls[0]!.body).toEqual({ any_sender: true });
  });

  it("create_inbox: passes for_required through with its next step", async () => {
    const body = err("for_required");
    await withToken({ "POST /v2/inboxes": { status: 400, body } });
    expect(await h!.call("create_inbox", { for: null })).toMatchObject({ isError: true, json: body });
  });

  it("wait_for_code: long-polls with the default wait and from_domain", async () => {
    const found = { status: "found", email_id: "eml_1", code: "123456", link: null, sender_check: "passed: verified sender on github.com" };
    const api = await withToken({ [`GET /v2/inboxes/${IBX}/code`]: { status: 200, body: found } });
    const r = await h!.call("wait_for_code", { inbox_id: IBX, from_domain: "github.com" });
    expect(r).toMatchObject({ isError: false, json: found });
    expect(api.calls[0].query).toEqual({ wait: "30", from_domain: "github.com", retry_key: expect.any(String) });
  });

  it("wait_for_code: \"waiting\" (nothing yet) is a normal result, not an error", async () => {
    const waiting = { status: "waiting", code: null, link: null, waited_s: 50, emails_received: 0, next_step: "Nothing yet. Call wait_for_code again." };
    const api = await withToken({ [`GET /v2/inboxes/${IBX}/code`]: { status: 200, body: waiting } });
    expect(await h!.call("wait_for_code", { inbox_id: IBX, wait_seconds: 50 })).toMatchObject({ isError: false, json: waiting });
    expect(api.calls[0].query).toEqual({ wait: "50", retry_key: expect.any(String) });
  });

  it("wait_for_code: refuses a wait above the server's 50 s cap without calling the API", async () => {
    const api = await withToken({});
    const r = await h!.client.callTool({ name: "wait_for_code", arguments: { inbox_id: IBX, wait_seconds: 60 } }).catch(() => ({ isError: true }));
    expect(r.isError).toBe(true);
    expect(api.calls).toHaveLength(0);
  });

  it("wait_for_code: passes ignored_other_domain through with its details", async () => {
    const ignored = err("ignored_other_domain", { anchor_domain: "github.com", ignored: [{ email_id: "eml_2", from_site: "gith0b.com", reason: "other_domain" }], ignored_total: 1 });
    const api = await withToken({ [`GET /v2/inboxes/${IBX}/code`]: { status: 409, body: ignored } });
    const r = await h!.call("wait_for_code", { inbox_id: IBX, wait_seconds: 5 });
    expect(r).toMatchObject({ isError: true, json: ignored });
    expect(api.calls[0].query).toEqual({ wait: "5", retry_key: expect.any(String) });
  });

  it("wait_for_code: says each code is handed over once, only while waiting", async () => {
    await withToken({});
    const { tools } = await h!.client.listTools();
    const description = tools.find((t) => t.name === "wait_for_code")!.description!;
    expect(description).toMatch(/once/);
    expect(description).toMatch(/resend/);
    expect(description).toMatch(/arrived_unrequested/);
    for (const name of ["list_emails", "wait_for_email"]) expect(tools.find((t) => t.name === name)!.description).toMatch(/code_withheld/);
  });

  it("wait_for_code: passes arrived_unrequested through with its next step", async () => {
    const unrequested = err("arrived_unrequested", { ignored: [{ email_id: "eml_5", from_site: "github.com" }], ignored_total: 1 });
    await withToken({ [`GET /v2/inboxes/${IBX}/code`]: { status: 409, body: unrequested } });
    expect(await h!.call("wait_for_code", { inbox_id: IBX })).toMatchObject({ isError: true, json: unrequested });
  });

  it("wait_for_code: tells the agent its human must handle held mail", async () => {
    await withToken({});
    const { tools } = await h!.client.listTools();
    expect(tools.find((t) => t.name === "wait_for_code")!.description).toMatch(/held_for_owner[^.]*human/);
  });

  it("wait_for_code: passes held_for_owner through with the email id, site, reason and next step", async () => {
    const held = err("held_for_owner", { email_id: "eml_6", from_site: "github.com", reason: "new_sign_in", held: [], held_total: 1 });
    await withToken({ [`GET /v2/inboxes/${IBX}/code`]: { status: 409, body: held } });
    expect(await h!.call("wait_for_code", { inbox_id: IBX })).toMatchObject({ isError: true, json: held });
  });

  it("wait_for_code: retries once after a lost answer, with the same retry_key", async () => {
    const found = { status: "found", email_id: "eml_1", code: "123456", link: null };
    let n = 0;
    const api = fakeApi({ [`GET /v2/inboxes/${IBX}/code`]: { status: 200, body: found } });
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (n++ === 0) {
        api.calls.push({ method: "GET", path: "lost", query: Object.fromEntries(new URL(String(input)).searchParams), headers: {}, body: null });
        throw new TypeError("fetch failed");
      }
      return api.fetch(input, init);
    }) as typeof fetch;
    h = await connect(flaky, { envToken: TOKEN });
    expect(await h!.call("wait_for_code", { inbox_id: IBX })).toMatchObject({ isError: false, json: found });
    expect(api.calls).toHaveLength(2);
    const [lost, retry] = api.calls;
    expect(lost!.query.retry_key).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(retry!.query.retry_key).toBe(lost!.query.retry_key);
  });

  it("wait_for_code: retries when the connection drops while the answer's body is read", async () => {
    const found = { status: "found", email_id: "eml_1", code: "123456", link: null };
    let n = 0;
    const api = fakeApi({ [`GET /v2/inboxes/${IBX}/code`]: { status: 200, body: found } });
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await api.fetch(input, init);
      if (n++ > 0) return res;
      // Headers arrived; the body stream then fails.
      const body = new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    h = await connect(flaky, { envToken: TOKEN });
    expect(await h!.call("wait_for_code", { inbox_id: IBX })).toMatchObject({ isError: false, json: found });
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]!.query.retry_key).toBe(api.calls[0]!.query.retry_key);
  });

  it("wait_for_code: the retry waits only for what is left of the wait, so the call stays under 60 seconds", async () => {
    const api = fakeApi({ [`GET /v2/inboxes/${IBX}/code`]: { status: 200, body: { status: "waiting" } } });
    let n = 0;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (n++ === 0) {
        api.calls.push({ method: "GET", path: "lost", query: Object.fromEntries(new URL(String(input)).searchParams), headers: {}, body: null });
        await new Promise((r) => setTimeout(r, 2100));
        throw new TypeError("fetch failed");
      }
      return api.fetch(input, init);
    }) as typeof fetch;
    h = await connect(flaky, { envToken: TOKEN });
    await h!.call("wait_for_code", { inbox_id: IBX, wait_seconds: 5 });
    expect(api.calls).toHaveLength(2);
    expect(api.calls[0]!.query.wait).toBe("5");
    expect(Number(api.calls[1]!.query.wait)).toBeLessThanOrEqual(3);
  });

  it("wait_for_code: uses a new retry_key on every call", async () => {
    const api = await withToken({ [`GET /v2/inboxes/${IBX}/code`]: { status: 200, body: { status: "waiting" } } });
    await h!.call("wait_for_code", { inbox_id: IBX, wait_seconds: 0 });
    await h!.call("wait_for_code", { inbox_id: IBX, wait_seconds: 0 });
    expect(api.calls[0]!.query.retry_key).not.toBe(api.calls[1]!.query.retry_key);
  });

  it("wait_for_email: waits after a cursor, trusted senders only by default", async () => {
    const page = { emails: [{ email_id: "eml_3", codes: [], links: [] }], has_more: false, latest_email_id: "eml_3" };
    const api = await withToken({ [`GET /v2/inboxes/${IBX}/emails`]: { status: 200, body: page } });
    const r = await h!.call("wait_for_email", { inbox_id: IBX, after: "eml_2", wait_seconds: 10 });
    expect(r).toMatchObject({ isError: false, json: page });
    expect(api.calls[0].query).toEqual({ wait: "10", after: "eml_2", trusted_only: "true" });
  });

  it("wait_for_email: passes inbox_expired through", async () => {
    await withToken({ [`GET /v2/inboxes/${IBX}/emails`]: { status: 410, body: err("inbox_expired", { expired_at: "z" }) } });
    expect(await h!.call("wait_for_email", { inbox_id: IBX })).toMatchObject({ isError: true, json: err("inbox_expired", { expired_at: "z" }) });
  });

  it("list_emails: does not wait, and can include withheld mail", async () => {
    const page = { emails: [{ email_id: "eml_4", withheld: "sender_unverified" }], has_more: false, latest_email_id: "eml_4" };
    const api = await withToken({ [`GET /v2/inboxes/${IBX}/emails`]: { status: 200, body: page } });
    const r = await h!.call("list_emails", { inbox_id: IBX, trusted_only: false });
    expect(r).toMatchObject({ isError: false, json: page });
    expect(api.calls[0].query).toEqual({ trusted_only: "false" });
  });

  it("list_emails: passes not_found through", async () => {
    await withToken({ [`GET /v2/inboxes/${IBX}/emails`]: { status: 404, body: err("not_found") } });
    expect(await h!.call("list_emails", { inbox_id: IBX })).toMatchObject({ isError: true, json: err("not_found") });
  });

  it("list_inboxes: returns the inboxes", async () => {
    const body = { inboxes: [{ inbox_id: IBX, address: "abc@shellmail.test" }] };
    await withToken({ "GET /v2/inboxes": { status: 200, body } });
    expect(await h!.call("list_inboxes")).toMatchObject({ isError: false, json: body });
  });

  it("list_inboxes: passes rate_limited through", async () => {
    await withToken({ "GET /v2/inboxes": { status: 429, body: err("rate_limited", { retry_after_s: 30 }) } });
    expect(await h!.call("list_inboxes")).toMatchObject({ isError: true, json: err("rate_limited", { retry_after_s: 30 }) });
  });

  it("delete_inbox: deletes", async () => {
    const api = await withToken({ [`DELETE /v2/inboxes/${IBX}`]: { status: 200, body: { deleted: true } } });
    expect(await h!.call("delete_inbox", { inbox_id: IBX })).toMatchObject({ isError: false, json: { deleted: true } });
    expect(api.calls[0].method).toBe("DELETE");
  });

  it("delete_inbox: passes not_found through", async () => {
    await withToken({ [`DELETE /v2/inboxes/${IBX}`]: { status: 404, body: err("not_found") } });
    expect(await h!.call("delete_inbox", { inbox_id: IBX })).toMatchObject({ isError: true, json: err("not_found") });
  });

  it("send_demo_code: sends", async () => {
    const body = { status: "sent", inbox_id: "ibx_demoaaaaaaaaaaaa", next_step: "Call wait_for_code." };
    await withToken({ "POST /v2/demo/send": { status: 202, body } });
    expect(await h!.call("send_demo_code")).toMatchObject({ isError: false, json: body });
  });

  it("send_demo_code: a server without demo inboxes is a normal no_demo result", async () => {
    await withToken({ "POST /v2/demo/send": { status: 503, body: err("demo_unavailable") } });
    expect(await h!.call("send_demo_code")).toMatchObject({ isError: false, json: { status: "no_demo", reason: "demo_unavailable" } });
  });

  it("send_demo_code: no live demo inbox (404) is a normal no_demo result", async () => {
    await withToken({ "POST /v2/demo/send": { status: 404, body: err("not_found") } });
    expect(await h!.call("send_demo_code")).toMatchObject({ isError: false, json: { status: "no_demo", reason: "not_found" } });
  });

  it("send_demo_code: passes demo_already_sent through", async () => {
    await withToken({ "POST /v2/demo/send": { status: 429, body: err("demo_already_sent") } });
    expect(await h!.call("send_demo_code")).toMatchObject({ isError: true, json: err("demo_already_sent") });
  });

  it("wait_for_approval: with a token already set, asks GET /v2/me whether it is approved", async () => {
    const me = { status: "approved", claimed: true, profile: "sandbox", owner: "a•••@example.com", probation_until: null, limits: { max_wait_s: 50 }, next_step: "Create an inbox." };
    const api = await withToken({ "GET /v2/me": { status: 200, body: me } });
    const r = await h!.call("wait_for_approval");
    expect(r).toMatchObject({ isError: false, json: me });
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v2/me"]);
    expect(api.calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("wait_for_approval: an env token still waiting for approval is reported as such", async () => {
    const me = { status: "waiting_for_approval", claimed: false, verify_url: "https://api.test/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e", next_step: "Ask your human to open it." };
    await withToken({ "GET /v2/me": { status: 200, body: me } });
    expect(await h!.call("wait_for_approval")).toMatchObject({ isError: false, json: me });
  });

  it("wait_for_approval: passes poll errors through", async () => {
    const api = fakeApi({
      "POST /v2/start": { status: 201, body: { session_secret: "sms_x", user_code: "WXYZ-BCDF", verify_url: "https://api.test/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e", expires_at: "e", demo: null } },
      "POST /v2/start/poll": { status: 429, body: err("rate_limited") },
    });
    h = await connect(api.fetch);
    await h.call("wait_for_approval");
    expect(await h.call("wait_for_approval")).toMatchObject({ isError: true, json: err("rate_limited") });
  });
});

describe("requests", () => {
  it("identify the client channel and version on every request, and nothing else about the user", async () => {
    const api = await withToken({
      "GET /v2/inboxes": { status: 200, body: { inboxes: [] } },
      "POST /v2/inboxes": { status: 201, body: {} },
    });
    await h!.call("list_inboxes");
    await h!.call("create_inbox", { for: "github.com" });
    for (const c of api.calls) {
      expect(c.headers["shellmail-client"]).toBe(`mcp/${VERSION}`);
      expect(Object.keys(c.headers).sort()).toEqual(expect.arrayContaining(["accept", "authorization", "shellmail-client"]));
      expect(Object.keys(c.headers).filter((k) => !["accept", "authorization", "shellmail-client", "content-type"].includes(k))).toEqual([]);
    }
  });

  it("refuses an inbox_id that is not an id, without calling the API", async () => {
    const api = await withToken({});
    const r = await h!.client.callTool({ name: "wait_for_code", arguments: { inbox_id: "../../v2/tokens" } }).catch((e: Error) => ({ isError: true, e }));
    expect(r.isError).toBe(true);
    expect(api.calls).toHaveLength(0);
  });

  it("turns a network failure into the same error shape", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    h = await connect(fetch, { envToken: TOKEN });
    const r = await h.call("list_inboxes");
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ error: "network_error" });
    expect(typeof r.json.next_step).toBe("string");
  });

  it("turns a non-JSON error page into the same error shape", async () => {
    await withToken({ "GET /v2/inboxes": { status: 502, raw: "<html>Bad gateway</html>" } });
    const r = await h!.call("list_inboxes");
    expect(r.isError).toBe(true);
    expect(r.json).toMatchObject({ error: "bad_response" });
    expect(r.text).not.toContain("<html>");
  });
});

describe("config", () => {
  it("reads the base URL and token from the environment, with one default URL", () => {
    expect(loadConfig({ HOME: "/h" }).apiUrl).toBe(DEFAULT_API_URL);
    const c = loadConfig({ SHELLMAIL_API_URL: "https://mail.example.test/", SHELLMAIL_TOKEN: " sma_x ", XDG_CONFIG_HOME: "/xdg" });
    expect(c).toEqual({ apiUrl: "https://mail.example.test", envToken: "sma_x", configDir: "/xdg/shellmail" });
    expect(loadConfig({ SHELLMAIL_CONFIG_DIR: "/c" }).configDir).toBe("/c");
  });

  it("keeps VERSION in step with package.json", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(VERSION).toBe(pkg.version);
    expect(CLIENT_ID).toBe(`mcp/${pkg.version}`);
  });

  it("keeps the registry server.json in step with package.json", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const server = JSON.parse(await readFile(new URL("../server.json", import.meta.url), "utf8"));
    // The registry checks that mcpName matches the server name, and that the npm version exists.
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.packages).toHaveLength(1);
    expect(server.packages[0]).toMatchObject({ registryType: "npm", identifier: pkg.name, version: pkg.version, transport: { type: "stdio" } });
    const env = Object.fromEntries(server.packages[0].environmentVariables.map((v: { name: string }) => [v.name, v]));
    expect(env.SHELLMAIL_API_URL).toMatchObject({ isRequired: false, isSecret: false });
    expect(env.SHELLMAIL_TOKEN).toMatchObject({ isRequired: false, isSecret: true });
  });
});
