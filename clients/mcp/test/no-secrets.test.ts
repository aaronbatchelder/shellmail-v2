// Promises the MCP client makes in the threat model and README: it never puts the agent token or the session
// secret in a tool result, in any state of the first run, and it hands the agent the server's message views as
// they are (codes, links and metadata), adding nothing of the email. docs/test-coverage.md lists these.
import { afterEach, describe, expect, it } from "vitest";
import { APPROVED_REPLY, PENDING_REPLY, START_REPLY, connect, fakeApi, type Harness } from "./helpers.js";

const IBX = "ibx_aaaaaaaaaaaaaaaa";
const ENV_TOKEN = "sma_envtokenenvtokenenvtoken";
const SECRET = /\b(sma|sms|smo)_[A-Za-z0-9]/;

// A message in the Sandbox view, as docs/api.md shows it.
const SANDBOX_VIEW = {
  email_id: "em_aaaaaaaaaaaaaaaaaaaa",
  received_at: "2026-12-27T10:15:00.000Z",
  from: "noreply@github.com",
  sender_domain: "github.com",
  sender_verified: true,
  subject: "Your GitHub launch code",
  codes: ["84213567"],
  links: [],
  flags: [],
};
const FOUND = (({ codes: _c, links: _l, ...rest }) => ({ ...rest, status: "found", code: "84213567", link: null, sender_check: "passed: verified sender on github.com" }))(SANDBOX_VIEW);

// Every agent route, answered the way the server answers it.
const ROUTES = {
  "POST /v2/inboxes": { status: 201, body: { inbox_id: IBX, address: "abc@shellmail.test", for_domain: "github.com", any_sender: false, expires_at: "x", created_at: "y" } },
  "GET /v2/inboxes": { status: 200, body: { inboxes: [{ inbox_id: IBX, address: "abc@shellmail.test", for_domain: "github.com", any_sender: false, expires_at: "x", created_at: "y" }] } },
  [`GET /v2/inboxes/${IBX}/code`]: { status: 200, body: FOUND },
  [`GET /v2/inboxes/${IBX}/emails`]: { status: 200, body: { emails: [SANDBOX_VIEW], has_more: false, latest_email_id: SANDBOX_VIEW.email_id } },
  [`DELETE /v2/inboxes/${IBX}`]: { status: 200, body: { deleted: true } },
  "POST /v2/demo/send": { status: 202, body: { status: "sent", inbox_id: "ibx_demoaaaaaaaaaaaa", next_step: "Call wait_for_code." } },
  "GET /v2/me": { status: 200, body: { status: "approved", claimed: true, profile: "sandbox", owner: "a•••@example.com", probation_until: null } },
};

// Each tool, with arguments that reach its route.
const CALLS: [string, Record<string, unknown>][] = [
  ["create_inbox", { for: "github.com" }],
  ["list_inboxes", {}],
  ["wait_for_code", { inbox_id: IBX, wait_seconds: 0 }],
  ["wait_for_email", { inbox_id: IBX, wait_seconds: 0 }],
  ["list_emails", { inbox_id: IBX }],
  ["delete_inbox", { inbox_id: IBX }],
  ["send_demo_code", {}],
  ["wait_for_approval", { wait_seconds: 0 }],
];

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

async function everyTool(): Promise<string[]> {
  const texts: string[] = [];
  for (const [name, args] of CALLS) texts.push((await h!.call(name, args)).text);
  return texts;
}

const expectNoSecret = (texts: string[]) => {
  expect(texts.length).toBeGreaterThan(0);
  for (const t of texts) expect(t).not.toMatch(SECRET);
};

describe("no tool result ever carries the agent token or the session secret", () => {
  it("while the first run waits for approval (demo token in use)", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY, "POST /v2/start/poll": PENDING_REPLY, ...ROUTES });
    h = await connect(api.fetch);
    expectNoSecret(await everyTool());
    // The secrets really were in play: the server got them.
    expect(api.calls.some((c) => c.headers.authorization === "Bearer sma_demotoken")).toBe(true);
    expect(api.calls.some((c) => c.body?.session_secret === START_REPLY.body.session_secret)).toBe(true);
  });

  it("when approval arrives on an ordinary call, and after it", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY, "POST /v2/start/poll": [PENDING_REPLY, APPROVED_REPLY], ...ROUTES });
    h = await connect(api.fetch);
    const texts = await everyTool();
    texts.push(...(await everyTool()));
    expectNoSecret(texts);
    expect(texts.some((t) => t.includes("a•••@example.com"))).toBe(true);
  });

  it("when wait_for_approval sees the approval", async () => {
    const api = fakeApi({ "POST /v2/start": START_REPLY, "POST /v2/start/poll": APPROVED_REPLY, ...ROUTES });
    h = await connect(api.fetch);
    const first = await h.call("create_inbox", { for: "github.com" });
    const approved = await h.call("wait_for_approval", { wait_seconds: 0 });
    expect(approved.json.status).toBe("approved");
    expectNoSecret([first.text, approved.text, ...(await everyTool())]);
  });

  it("when an expired session turns out to have been approved", async () => {
    const expired = { error: "session_expired", message: "This session has expired.", next_step: "Start a new session (POST /v2/start)." };
    const api = fakeApi({ "POST /v2/start": START_REPLY, ...ROUTES, "POST /v2/start/poll": { status: 410, body: expired } });
    h = await connect(api.fetch);
    const first = await h.call("list_inboxes");
    const approved = await h.call("wait_for_approval", { wait_seconds: 0 });
    expect(approved.json.status).toBe("approved");
    expectNoSecret([first.text, approved.text, ...(await everyTool())]);
  });

  it("with SHELLMAIL_TOKEN set", async () => {
    const api = fakeApi(ROUTES);
    h = await connect(api.fetch, { envToken: ENV_TOKEN });
    const texts = await everyTool();
    expectNoSecret(texts);
    for (const t of texts) expect(t).not.toContain(ENV_TOKEN);
    expect(api.calls.every((c) => c.headers.authorization === `Bearer ${ENV_TOKEN}`)).toBe(true);
  });

  it("when every call fails", async () => {
    const unauthorized = { status: 401, body: { error: "unauthorized", message: "Unknown token.", next_step: "Start a new session (POST /v2/start)." } };
    const failing = Object.fromEntries(Object.keys(ROUTES).map((k) => [k, unauthorized]));
    const api = fakeApi(failing);
    h = await connect(api.fetch, { envToken: ENV_TOKEN });
    const texts = await everyTool();
    expectNoSecret(texts);
    for (const t of texts) expect(t).not.toContain(ENV_TOKEN);
  });
});

describe("tool results add nothing of the email to what the server returned", () => {
  it("wait_for_code and list_emails return the server's views field for field", async () => {
    const api = fakeApi(ROUTES);
    h = await connect(api.fetch, { envToken: ENV_TOKEN });
    expect((await h.call("wait_for_code", { inbox_id: IBX, wait_seconds: 0 })).json).toEqual(FOUND);
    expect((await h.call("list_emails", { inbox_id: IBX })).json).toEqual(ROUTES[`GET /v2/inboxes/${IBX}/emails`].body);
    expect((await h.call("wait_for_email", { inbox_id: IBX, wait_seconds: 0 })).json).toEqual(ROUTES[`GET /v2/inboxes/${IBX}/emails`].body);
    // And no tool asks the server for a body: the raw download is an owner route.
    expect(api.calls.some((c) => c.path.includes("/raw"))).toBe(false);
  });
});
