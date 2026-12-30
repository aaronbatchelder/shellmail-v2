// test/next-steps.test.ts — what an agent is told to do next reads as an action first, with the REST call
// second, so MCP and skill clients (which call tools, not paths) can act on it too.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { approve, deny, poll, start, startAndLink } from "./start-helpers";

beforeEach(() => { memoryOutbox.length = 0; });

// Starts with words, not a method and path or a header; any REST call is in parentheses after them.
const RAW_REST_FIRST = /^(GET|POST|PUT|PATCH|DELETE) \/|^Send Authorization/;
const expectWordsFirst = (text: string) => {
  expect(text).not.toMatch(RAW_REST_FIRST);
  for (const m of text.matchAll(/\b(GET|POST|PUT|PATCH|DELETE) \/v2\/[^\s).,]+/g)) {
    expect(text.slice(0, m.index), `${m[0]} in "${text}"`).toMatch(/\([^)]*$/);
  }
};

describe("agent-facing next steps", () => {
  it("a missing or bad token is told what to use, and how to get one", async () => {
    for (const token of [undefined, "sma_nope"]) {
      const r = await call("GET", "/v2/inboxes", { token });
      expect(r.json.error).toBe("unauthorized");
      expectWordsFirst(r.json.next_step);
      expect(r.json.next_step).toContain("Authorization: Bearer <token>");
      expect(r.json.next_step).toMatch(/start a new session \(POST \/v2\/start\)/i);
    }
  });

  it("an owner key on an agent route is told to use an agent token", async () => {
    const { owner_key } = await signup();
    const r = await call("GET", "/v2/inboxes", { token: owner_key });
    expect(r.json.error).toBe("wrong_credential");
    expectWordsFirst(r.json.next_step);
  });

  it("session_expired and session_denied say to start a new session", async () => {
    const s = (await start()).json;
    await env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(new Date(Date.now() - 1000).toISOString()).run();
    const expired = await poll(s.session_secret);
    expect(expired.json.error).toBe("session_expired");
    expectWordsFirst(expired.json.next_step);
    expect(expired.json.next_step).toMatch(/^Start a new session \(POST \/v2\/start\)/);

    const { session, link } = await startAndLink("d@example.com");
    await deny(link);
    const denied = await poll(session.session_secret);
    expect(denied.json.error).toBe("session_denied");
    expectWordsFirst(denied.json.next_step);
    expect(denied.json.next_step).toMatch(/no longer works/);
  });

  it("a bad session secret, start_busy and the demo send are worded as actions", async () => {
    expectWordsFirst((await poll("sma_x")).json.next_step);
    const busy = await start({}, { env: { START_HOURLY_CAP: "0" } });
    expect(busy.json.error).toBe("start_busy");
    expectWordsFirst(busy.json.next_step);
    const s = (await start({}, { ip: "203.0.113.77" })).json;
    const sent = await call("POST", "/v2/demo/send", { token: s.demo.agent_token });
    expect(sent.status).toBe(202);
    expectWordsFirst(sent.json.next_step);
    expect(sent.json.next_step).toMatch(/^Wait for the code with wait_for_code/);
    const { agent_token } = await signup();
    expectWordsFirst((await call("POST", "/v2/demo/send", { token: agent_token })).json.next_step);
  });

  it("the start message names actions first", async () => {
    for (const demo of [true, false]) expectWordsFirst((await start({ demo }, { ip: `203.0.113.${demo ? 80 : 81}` })).json.message);
  });
});

describe("approval says the same token keeps working", () => {
  it("claim_required says no new token is issued", async () => {
    const s = (await start()).json;
    const r = await call("POST", "/v2/inboxes", { token: s.demo.agent_token, body: { any_sender: true } });
    expect(r.json.error).toBe("claim_required");
    expect(r.json.next_step).toMatch(/this same token works here; no new token is issued/);
  });

  it("poll refuses an approved session more than 7 days after approval, even if retention has not run", async () => {
    const { session, link } = await startAndLink("late@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    const old = new Date(Date.now() - 7 * 24 * 3_600_000 - 1000).toISOString();
    await env.DB.prepare("UPDATE start_sessions SET approved_at = ? WHERE status = 'approved'").bind(old).run();
    const p = await poll(session.session_secret);
    expect(p.status).toBe(410);
    expect(p.json.error).toBe("session_expired");
  });

  it("poll says token_revoked, not that the token works, once the human revoked it", async () => {
    const { session, link } = await startAndLink("rev@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    await env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = (SELECT token_id FROM start_sessions WHERE status = 'approved')").bind(new Date().toISOString()).run();
    const p = await poll(session.session_secret);
    expect(p.status).toBe(410);
    expect(p.json.error).toBe("token_revoked");
    expect(p.json.agent_token).toBeUndefined();
  });

  it("the approved poll says agent_token is the same token, already working", async () => {
    const { session, link } = await startAndLink("same@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    const p = await poll(session.session_secret);
    expect(p.json.agent_token).toBe(session.demo.agent_token);
    expect(p.json.message).toMatch(/same token/);
    expectWordsFirst(p.json.message);
  });
});
