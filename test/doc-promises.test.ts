// test/doc-promises.test.ts — promises from README.md, docs/api.md, docs/privacy.md and the threat model that had
// no test of their own. Each describe names the promise; each has the allowed case and the refused case.
// docs/test-coverage.md maps every documented promise to the tests that cover it.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { OPTOUT_ALL_HOUR } from "../src/api/optout";
import { optoutNet } from "../src/optout";
import { ROUTES } from "../src/policy";
import { LINK_TTL_MS } from "../src/start";
import { memoryOutbox } from "../src/mailer";
import { call, deliver, deliverRaw, pass, signup, unparsable } from "./helpers";
import { approve, linkPath, page, startAndLink } from "./start-helpers";

afterEach(() => vi.restoreAllMocks());

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const create = (token: string, body: unknown) => call("POST", "/v2/inboxes", { token, body });
const tokenIdOf = async (email = "owner@example.com") =>
  (await env.DB.prepare("SELECT t.id FROM tokens t JOIN owners o ON o.id = t.owner_id WHERE o.email = ? ORDER BY t.created_at LIMIT 1").bind(email).first<string>("id"))!;
// `n` rate events under `key`, all within the last hour.
const seedRate = (key: string, n: number) =>
  env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2) INSERT INTO rate_events (key, ts) SELECT ?1, ?3 FROM n")
    .bind(key, n, ago(60_000)).run();

// A request with extra headers (the shared `call` helper sets only Authorization and CF-Connecting-IP).
async function callWith(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const h: Record<string, string> = { ...headers };
  if (body !== undefined) h["Content-Type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://shellmail.test${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

// ---------------------------------------------------------------------------------------------
// Rate limits
// ---------------------------------------------------------------------------------------------

describe("POST /v2/inboxes is limited to 60 an hour per token", () => {
  it("creates the 60th inbox of the hour and refuses the 61st with 429 rate_limited", async () => {
    const { agent_token } = await signup();
    await seedRate(`inbox:${await tokenIdOf()}`, 59);
    expect((await create(agent_token, { for: "acme.com" })).status).toBe(201);
    const r = await create(agent_token, { for: "other.com" });
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ error: "rate_limited", next_step: expect.stringMatching(/minutes/) });
  });

  it("counts each token on its own: another token of the same owner still creates inboxes", async () => {
    const { owner_key, agent_token } = await signup();
    await seedRate(`inbox:${await tokenIdOf()}`, 60);
    expect((await create(agent_token, { for: "acme.com" })).status).toBe(429);
    const other = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json.token;
    expect((await create(other, { for: "acme.com" })).status).toBe(201);
  });

  it("does not count inbox creations older than an hour", async () => {
    const { agent_token } = await signup();
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60) INSERT INTO rate_events (key, ts) SELECT ?1, ?2 FROM n")
      .bind(`inbox:${await tokenIdOf()}`, ago(HOUR + 60_000)).run();
    expect((await create(agent_token, { for: "acme.com" })).status).toBe(201);
  });
});

describe("POST /v2/optout is limited to 500 checks an hour in all", () => {
  // DNS answers a public address for every name; every well-known file is missing.
  const net = () =>
    vi.spyOn(optoutNet, "fetch").mockImplementation(async (req: Request) => {
      const url = new URL(req.url);
      if (url.hostname === "cloudflare-dns.com") {
        const name = url.searchParams.get("name")!;
        const answer = url.searchParams.get("type") === "AAAA" ? [] : [{ name, type: 1, data: "93.184.216.34" }];
        return Response.json({ Status: 0, Answer: answer });
      }
      return new Response("nope", { status: 404 });
    });

  it("still checks the 500th request of the hour, from anyone, and refuses the 501st", async () => {
    expect(OPTOUT_ALL_HOUR).toBe(500);
    const spy = net();
    await seedRate("optout-all", OPTOUT_ALL_HOUR - 1);
    const last = await call("POST", "/v2/optout", { body: { domain: "first.com" }, ip: "198.51.100.1" });
    expect([last.status, last.json.error]).toEqual([422, "optout_not_verified"]);
    spy.mockClear();
    const refused = await call("POST", "/v2/optout", { body: { domain: "second.com" }, ip: "198.51.100.2" });
    expect([refused.status, refused.json.error]).toEqual([429, "rate_limited"]);
    expect(spy).not.toHaveBeenCalled(); // refused before anything is fetched
  });
});

// ---------------------------------------------------------------------------------------------
// The approval flow
// ---------------------------------------------------------------------------------------------

describe("a sign-in link from /go is valid for 24 hours", () => {
  it("is stored to expire 24 hours after it was sent", async () => {
    expect(LINK_TTL_MS).toBe(24 * HOUR);
    const before = Date.now();
    await startAndLink("human@example.com");
    const row = await env.DB.prepare("SELECT expires_at FROM owner_codes WHERE purpose = 'link'").first<string>("expires_at");
    const expiresMs = Date.parse(row!);
    expect(expiresMs).toBeGreaterThanOrEqual(before + LINK_TTL_MS);
    expect(expiresMs).toBeLessThanOrEqual(Date.now() + LINK_TTL_MS);
  });

  it("approves while it is valid", async () => {
    const { link, code } = await startAndLink("human@example.com");
    await env.DB.prepare("UPDATE owner_codes SET expires_at = ? WHERE purpose = 'link'").bind(new Date(Date.now() + 60_000).toISOString()).run();
    expect((await approve(link, {}, { confirm_code: code })).status).toBe(200);
    expect(await env.DB.prepare("SELECT status FROM start_sessions").first<string>("status")).toBe("approved");
  });

  it("opens nothing and decides nothing once expired, even while its session is still pending", async () => {
    const { link, code } = await startAndLink("human@example.com");
    await env.DB.prepare("UPDATE owner_codes SET expires_at = ? WHERE purpose = 'link'").bind(ago(1000)).run();
    expect((await page("GET", link)).status).toBe(404);
    expect((await approve(link, {}, { confirm_code: code })).status).toBe(404);
    expect((await page("POST", link, { action: "deny" })).status).toBe(404);
    const s = await env.DB.prepare("SELECT status, expires_at FROM start_sessions").first<{ status: string; expires_at: string }>();
    expect(s!.status).toBe("pending");
    expect(Date.parse(s!.expires_at)).toBeGreaterThan(Date.now());
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owners WHERE tier = 'verified'").first<number>("n")).toBe(0);
  });
});

describe("HTML pages escape every value they show", () => {
  // Allowed in an email's local part, and markup if a page printed it raw.
  const EMAIL = "o'brien&co@example.com";

  it("the approval page shows the typed email escaped", async () => {
    const { link } = await startAndLink(EMAIL);
    const r = await page("GET", link);
    expect(r.status).toBe(200);
    expect(r.text).toContain("o&#39;brien&amp;co@example.com");
    expect(r.text).not.toContain(EMAIL);
  });

  it("the page after approving shows it escaped too", async () => {
    const { link, code } = await startAndLink(EMAIL);
    const r = await approve(link, {}, { confirm_code: code });
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(EMAIL);
  });

  it("the approval page for an existing account shows it escaped", async () => {
    await signup(EMAIL);
    memoryOutbox.length = 0; // startAndLink reads the newest mail to the address; signup sent one too
    const { link } = await startAndLink(EMAIL);
    const r = await page("GET", link);
    expect(r.text).toContain("o&#39;brien&amp;co@example.com");
    expect(r.text).not.toContain(EMAIL);
  });

  it("a plain email is shown as typed", async () => {
    const { link } = await startAndLink("plain@example.com");
    expect((await page("GET", link)).text).toContain("plain@example.com");
  });
});

// ---------------------------------------------------------------------------------------------
// What an agent can do, and what it can never get
// ---------------------------------------------------------------------------------------------

describe("an agent cannot send, reply or forward", () => {
  it("has no such route: the only route that sends anything is the demo's, which writes into the demo inbox", () => {
    const sending = Object.keys(ROUTES).filter((k) => /send|reply|forward|outbox|smtp/i.test(k));
    expect(sending).toEqual(["POST /v2/demo/send"]);
  });

  it.each([
    "/v2/send",
    "/v2/inboxes/:id/send",
    "/v2/inboxes/:id/reply",
    "/v2/inboxes/:id/forward",
    "/v2/emails/:em/reply",
    "/v2/emails/:em/forward",
    "/v2/messages",
  ])("answers 404 to POST %s with an approved agent token, and sends nothing", async (template) => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    memoryOutbox.length = 0;
    const path = template.replace(":id", inbox.inbox_id).replace(":em", "em_aaaaaaaaaaaaaaaaaaaa");
    const r = await call("POST", path, { token: agent_token, body: { to: "victim@example.com", subject: "hi", text: "hi" } });
    expect(r.status).toBe(404);
    expect(memoryOutbox).toHaveLength(0);
  });
});

describe("GET /v2/me gives an unapproved token its approval link only while the session can be approved", () => {
  it("names verify_url while the session is pending, and null once it can no longer be approved", async () => {
    const s = (await call("POST", "/v2/start", { body: {} })).json;
    const token = s.demo.agent_token as string;
    expect((await call("GET", "/v2/me", { token })).json).toMatchObject({ status: "waiting_for_approval", verify_url: s.verify_url });
    // The session ends before the token's own expiry has been applied.
    await env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(ago(1000)).run();
    const r = await call("GET", "/v2/me", { token });
    expect(r.json).toMatchObject({ status: "waiting_for_approval", verify_url: null });
    expect(r.json.next_step).toMatch(/new one \(POST \/v2\/start\)/);
  });
});

describe("the owner key never reaches an agent", () => {
  it("is in no response to an agent token or an unapproved token, on any route", async () => {
    const { owner_key, agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Your code", text: "Your code is 482913", auth: pass("acme.com") });
    const unclaimed = (await call("POST", "/v2/start", { body: {} })).json;
    const ids: Record<string, string> = { "/v2/emails/:id/raw": "em_aaaaaaaaaaaaaaaaaaaa", "/v2/tokens/:id": "tok_aaaaaaaaaaaaaaaaaaaa" };
    // Every route; deletions last so the reads have something to show.
    const keys = Object.keys(ROUTES).sort((a, b) => Number(a.startsWith("DELETE")) - Number(b.startsWith("DELETE")));
    const texts: string[] = [unclaimed.session_secret ? JSON.stringify(unclaimed) : ""];
    for (const token of [unclaimed.demo?.agent_token, agent_token].filter(Boolean) as string[]) {
      for (const key of keys) {
        const [method, template] = key.split(" ") as [string, string];
        const path = template.replace(":id", ids[template] ?? inbox.inbox_id).replace(":token", "a".repeat(32));
        const r = method === "GET" || method === "DELETE"
          ? await call(method, path, { token })
          : await call(method, path, { token, body: method === "POST" && template === "/v2/inboxes" ? { for: "acme.com" } : {} });
        texts.push(r.text);
      }
    }
    expect(texts.length).toBeGreaterThan(Object.keys(ROUTES).length);
    for (const t of texts) {
      expect(t).not.toContain(owner_key);
      expect(t).not.toMatch(/smo_[A-Za-z0-9]/);
    }
    // The owner key still works: it was the agent that could not see it.
    expect((await call("GET", "/v2/tokens", { token: owner_key })).status).toBe(200);
  });
});

describe("agent-facing message views carry only the documented fields", () => {
  // docs/api.md, Message views.
  const SANDBOX = ["email_id", "received_at", "from", "sender_domain", "sender_verified", "subject", "codes", "links", "code_withheld", "held", "flags"];
  const WITHHELD = ["email_id", "received_at", "sender_site", "sender_verified", "flags", "withheld"];
  // A Sandbox view without codes and links, plus status, code, link and sender_check.
  const FOUND = [...SANDBOX.filter((k) => k !== "codes" && k !== "links"), "status", "code", "link", "sender_check"];
  const ERROR = ["error", "message", "next_step"];
  const IGNORED = [...ERROR, "anchor_domain", "anchor_site", "ignored", "ignored_total"];
  const HELD = [...ERROR, "email_id", "from_site", "reason", "held", "held_total"];
  const subset = (o: object, allowed: string[], what: string) => expect(Object.keys(o).filter((k) => !allowed.includes(k)), what).toEqual([]);

  it("lists every kind of mail in the Sandbox or withheld view, and nothing else", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    const to = inbox.address;
    await deliver({ from: "no-reply@acme.com", to, subject: "Your code", text: "Your verification code is 111111", auth: pass("acme.com") });
    await deliver({ from: "no-reply@acme.com", to, subject: "Your code", text: "Your verification code is 482913", auth: pass("acme.com") });
    await deliver({ from: "no-reply@acme.com", to, subject: "Please verify your device", text: "We did not recognize your device. Verification code: 555555", auth: pass("acme.com") });
    await deliver({ from: "no-reply@acme-login.com", to, subject: "Your code", text: "Your verification code is 999999", auth: pass("acme-login.com") });
    await deliver({ from: "no-reply@acme.com", to, subject: "Your code", text: "Your verification code is 888888" });
    await deliverRaw(to, unparsable(to));
    await deliver({ from: "news@acme.com", to, subject: "Welcome", text: "Welcome aboard.", auth: pass("acme.com") });

    const found = await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: agent_token });
    expect(found.json).toMatchObject({ status: "found", code: "482913" });
    subset(found.json, FOUND, "found");

    const listed = (await call("GET", `/v2/inboxes/${inbox.inbox_id}/emails`, { token: agent_token })).json.emails as Record<string, unknown>[];
    expect(listed).toHaveLength(7);
    const withheld = listed.filter((e) => "withheld" in e);
    expect(withheld.map((e) => e.withheld).sort()).toEqual(["other_domain", "sender_unverified", "unparsed"]);
    for (const e of withheld) expect(Object.keys(e).sort(), String(e.withheld)).toEqual([...WITHHELD].sort());
    for (const e of listed.filter((e) => !("withheld" in e))) subset(e, SANDBOX, String(e.code_withheld ?? "sandbox"));
    expect(listed.map((e) => e.code_withheld).filter(Boolean).sort()).toEqual(["already_delivered", "held_for_owner", "superseded"]);
  });

  it("carries only the documented fields in wait_for_code's warnings", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    const getCode = () => call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: agent_token });
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Please verify your device", text: "We did not recognize your device. Verification code: 555555", auth: pass("acme.com") });
    const held = await getCode();
    expect(held.json.error).toBe("held_for_owner");
    subset(held.json, HELD, "held_for_owner");
    for (const h of held.json.held) subset(h, ["email_id", "from_site", "reason"], "held entry");

    await deliver({ from: "no-reply@acme-login.com", to: inbox.address, subject: "Your code", text: "Your verification code is 999999", auth: pass("acme-login.com") });
    const ignored = await getCode();
    expect(ignored.json.error).toBe("ignored_other_domain");
    subset(ignored.json, IGNORED, "ignored_other_domain");
    for (const e of ignored.json.ignored) subset(e, ["email_id", "from_site", "sender_verified", "reason"], "ignored entry");
  });
});

describe("the owner sees the newest 20 held emails per inbox, and how many there are", () => {
  it("lists 20 of 22 held emails, newest first, with the full count", async () => {
    const { owner_key, agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    for (let i = 0; i < 22; i++) {
      await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Please verify your device", text: `We did not recognize your device. Verification code: ${100000 + i}`, auth: pass("acme.com") });
    }
    const listed = (await call("GET", "/v2/owner/inboxes", { token: owner_key })).json.inboxes[0];
    expect(listed.held_count).toBe(22);
    expect(listed.held).toHaveLength(20);
    const times = listed.held.map((h: { received_at: string }) => h.received_at);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it("lists all of them when there are fewer than 20", async () => {
    const { owner_key, agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    for (let i = 0; i < 3; i++) {
      await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Please verify your device", text: `We did not recognize your device. Verification code: ${100000 + i}`, auth: pass("acme.com") });
    }
    const listed = (await call("GET", "/v2/owner/inboxes", { token: owner_key })).json.inboxes[0];
    expect([listed.held_count, listed.held.length]).toEqual([3, 3]);
  });
});

// ---------------------------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------------------------

describe("an agent added to an existing account holds at most 3 live inboxes for 24 hours", () => {
  async function addedAgent() {
    await signup("h@example.com");
    memoryOutbox.length = 0;
    const { session, link } = await startAndLink("h@example.com");
    const before = Date.now();
    expect((await approve(link, {}, { confirm_code: session.user_code })).status).toBe(200);
    return { token: session.demo.agent_token as string, before };
  }

  it("sets the probation to end 24 hours after approval", async () => {
    const { token, before } = await addedAgent();
    const until = Date.parse((await call("GET", "/v2/me", { token })).json.probation_until);
    expect(until).toBeGreaterThanOrEqual(before + 24 * HOUR - 1000);
    expect(until).toBeLessThanOrEqual(Date.now() + 24 * HOUR);
  });

  it("refuses a 4th live inbox during the probation, and allows it once the 24 hours are over", async () => {
    const { token } = await addedAgent();
    // The session's demo inbox is the first of the 3.
    for (const site of ["a.com", "b.com"]) expect((await create(token, { for: site })).status).toBe(201);
    expect((await create(token, { for: "d.com" })).json.error).toBe("probation_limit");
    await env.DB.prepare("UPDATE tokens SET probation_until = ? WHERE probation_until IS NOT NULL").bind(ago(1000)).run();
    expect((await create(token, { for: "d.com" })).status).toBe(201);
    expect((await call("GET", "/v2/me", { token })).json.limits.max_live_inboxes).toBe(10);
  });
});

describe("create_inbox names the caps in the documented order", () => {
  // site_opted_out, then site_cap_reached, then probation_limit, then inbox_cap_reached.
  async function probatedOwnerWithThreeInboxes() {
    const { agent_token } = await signup();
    await env.DB.prepare("UPDATE tokens SET probation_until = ?").bind(new Date(Date.now() + HOUR).toISOString()).run();
    for (const site of ["acme.com", "acme.com", "other.com"]) expect((await create(agent_token, { for: site })).status).toBe(201);
    return agent_token;
  }

  it("site_opted_out comes before site_cap_reached", async () => {
    const token = await probatedOwnerWithThreeInboxes();
    await env.DB.prepare("INSERT INTO site_optouts (site, source, created_at) VALUES ('acme.com', 'manual', ?)").bind(new Date().toISOString()).run();
    expect((await create(token, { for: "acme.com" })).json.error).toBe("site_opted_out");
  });

  it("site_cap_reached comes before probation_limit", async () => {
    const token = await probatedOwnerWithThreeInboxes();
    expect((await create(token, { for: "acme.com" })).json.error).toBe("site_cap_reached");
    expect((await create(token, { for: "third.com" })).json.error).toBe("probation_limit");
  });

  it("probation_limit comes before inbox_cap_reached", async () => {
    const token = await probatedOwnerWithThreeInboxes();
    const r = await call("POST", "/v2/inboxes", { token, body: { for: "third.com" }, env: { LIVE_INBOX_CAP: "3" } });
    expect([r.status, r.json.error]).toEqual([403, "probation_limit"]);
  });

  it("without probation, the live cap is what refuses", async () => {
    const token = await probatedOwnerWithThreeInboxes();
    await env.DB.prepare("UPDATE tokens SET probation_until = NULL").run();
    const r = await call("POST", "/v2/inboxes", { token, body: { for: "third.com" }, env: { LIVE_INBOX_CAP: "3" } });
    expect([r.status, r.json.error]).toEqual([429, "inbox_cap_reached"]);
    expect((await call("POST", "/v2/inboxes", { token, body: { for: "third.com" } })).status).toBe(201);
  });
});

// ---------------------------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------------------------

describe("the ShellMail-Client header: only its channel is kept", () => {
  const VERSION = "9.8.7-zq";
  const dump = async () => {
    const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'").all<{ name: string }>()).results;
    const rows: unknown[] = [];
    for (const { name } of tables) rows.push(name, (await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results);
    return JSON.stringify(rows);
  };

  it("stores no version from agent and owner calls", async () => {
    const { owner_key, agent_token } = await signup();
    const header = { "ShellMail-Client": `mcp/${VERSION}` };
    const agent = { ...header, Authorization: `Bearer ${agent_token}` };
    const inbox = (await callWith("POST", "/v2/inboxes", agent, { for: "acme.com" })).json;
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Your code", text: "Your verification code is 482913", auth: pass("acme.com") });
    await callWith("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, agent);
    await callWith("GET", `/v2/inboxes/${inbox.inbox_id}/emails`, agent);
    await callWith("GET", "/v2/inboxes", agent);
    await callWith("GET", "/v2/me", agent);
    await callWith("POST", "/v2/tokens", { ...header, Authorization: `Bearer ${owner_key}` }, {});
    await callWith("POST", "/v2/owners", header, { email: "second@example.com" });
    expect(await dump()).not.toContain(VERSION);
  });

  it("is kept whole only on a first-run session and the owner it creates, as docs/api.md says", async () => {
    await callWith("POST", "/v2/start", { "ShellMail-Client": `mcp/${VERSION}` }, {});
    expect(await env.DB.prepare("SELECT client FROM start_sessions").first<string>("client")).toBe(`mcp/${VERSION}`);
    expect(await env.DB.prepare("SELECT origin_client FROM owners WHERE id <> 'own_detached'").first<string>("origin_client")).toBe(`mcp/${VERSION}`);
  });
});

describe("secrets are stored as hashes only", () => {
  it("keeps no owner key, agent token or session secret in D1, while each one still works", async () => {
    const { owner_key, agent_token } = await signup();
    const extra = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json.token as string;
    const { session, link } = await startAndLink("human@example.com");
    const linkToken = link.split("/").at(-1)!;
    const pendingLink = JSON.stringify((await env.DB.prepare("SELECT * FROM owner_codes").all()).results);
    expect(pendingLink).not.toContain(linkToken); // stored as a hash while it waits
    await approve(link, {}, { confirm_code: session.user_code });
    const verifyToken = new URL(session.verify_url).pathname.split("/").at(-1)!;
    const secrets = [owner_key, agent_token, extra, session.session_secret, session.demo.agent_token, linkToken, verifyToken];
    const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results;
    for (const { name } of tables) {
      const text = JSON.stringify((await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results);
      for (const secret of secrets) expect(text, name).not.toContain(secret);
      expect(text, name).not.toMatch(/\b(sma|smo|sms)_[A-Za-z0-9]{8,}/);
    }
    expect((await call("GET", "/v2/me", { token: agent_token })).status).toBe(200);
    expect((await call("GET", "/v2/me", { token: session.demo.agent_token })).status).toBe(200);
    expect((await call("GET", "/v2/tokens", { token: owner_key })).status).toBe(200);
  });
});

describe("owner codes and sign-in links are deleted once used", () => {
  it("removes the 6-digit code when it is redeemed, and keeps an unused one until it expires", async () => {
    memoryOutbox.length = 0;
    await call("POST", "/v2/owners", { body: { email: "a@example.com" } });
    await call("POST", "/v2/owners", { body: { email: "b@example.com" } });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.find((m) => m.to === "a@example.com")!.text)![1];
    expect((await call("POST", "/v2/owners/verify", { body: { email: "a@example.com", code } })).status).toBe(200);
    const left = (await env.DB.prepare("SELECT email FROM owner_codes").all<{ email: string }>()).results.map((r) => r.email);
    expect(left).toEqual(["b@example.com"]);
  });

  it("removes the sign-in link when the human decides, and keeps it while they have not", async () => {
    const { link, code } = await startAndLink("human@example.com");
    await page("GET", link);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes WHERE purpose = 'link'").first<number>("n")).toBe(1);
    await approve(link, {}, { confirm_code: code });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes WHERE purpose = 'link'").first<number>("n")).toBe(0);
  });
});

describe("Worker logs carry ids, domains, counts and error names only", () => {
  it("logs no email address, subject, code, body, secret or inbox address across a whole session", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")));
    }
    const { owner_key, agent_token } = await signup("owner-person@example.com");
    const { session, link } = await startAndLink("human-person@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    const mail = (from: string, auth?: string) =>
      deliver({ from, fromName: "Sender Name Marker", to: inbox.address, subject: "Subject marker Qz7", text: "Your code is 482913\n\nBody marker Kp4", auth });
    await mail("no-reply@acme.com", pass("acme.com"));
    await mail("no-reply@acme-login.com", pass("acme-login.com"));
    await mail("no-reply@acme.com");
    await deliverRaw(inbox.address, unparsable(inbox.address));
    await deliverRaw(`nobody@${env.DOMAIN}`, "Subject: Subject marker Qz7\r\n\r\nBody marker Kp4");
    await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: agent_token });
    await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: agent_token });
    await call("GET", `/v2/inboxes/${inbox.inbox_id}/emails`, { token: agent_token });
    await call("GET", "/v2/me", { token: "sma_not-a-real-token" });
    await call("POST", "/v2/owners", { body: { email: "x@shellmail.test" } });
    await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token });

    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0); // the Worker did log: what it logged is the point
    for (const s of [
      "owner-person", "human-person", "Subject marker", "Body marker", "Sender Name Marker", "482913",
      inbox.address.split("@")[0], owner_key, agent_token, session.session_secret, link.split("/").at(-1),
    ]) expect(text, String(s)).not.toContain(s);
  });
});

describe("a first-run session stores no raw IP", () => {
  it("keeps an HMAC of the network, never the address, anywhere in D1", async () => {
    const { link, code } = await startAndLinkFrom("203.0.113.77");
    await approve(link, { ip: "203.0.113.77" }, { confirm_code: code });
    const tables = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>()).results;
    for (const { name } of tables) {
      const text = JSON.stringify((await env.DB.prepare(`SELECT * FROM "${name}"`).all()).results);
      expect(text, name).not.toContain("203.0.113");
    }
    expect(await env.DB.prepare("SELECT ip_bucket FROM start_sessions LIMIT 1").first<string>("ip_bucket")).toMatch(/^[0-9a-f]{64}$/);
  });
});

async function startAndLinkFrom(ip: string) {
  const s = await call("POST", "/v2/start", { body: {}, ip });
  const go = new URL(s.json.verify_url).pathname;
  await page("POST", go, { email: "human@example.com", confirm_code: s.json.user_code }, { ip });
  return { link: linkPath("human@example.com"), code: s.json.user_code as string };
}
