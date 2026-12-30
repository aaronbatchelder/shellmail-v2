// retry_key: a client that lost a found answer may ask again with the same key within 10 seconds.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { purgeInbox } from "../src/purge";
import { call, deliver, pass, signup } from "./helpers";

async function setup() {
  const { agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } })).json;
  return { token: agent_token, inbox };
}
const getCode = (token: string, inbox: { inbox_id: string }, query = "") => call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0${query}`, { token });
const codeMail = (to: string, code: string) =>
  deliver({ from: "no-reply@acme.com", to, subject: "Code", text: `Your verification code is ${code}`, auth: pass("acme.com") });

describe("retry_key", () => {
  it("returns the same found answer to the same key, and only to it", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    const first = await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    expect(first.json).toMatchObject({ status: "found", code: "482913" });
    const again = await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    expect(again.status).toBe(200);
    expect(again.json).toEqual(first.json);
    expect((await getCode(token, inbox, "&retry_key=k-bbbbbbbb2")).json.status).toBe("waiting");
    expect((await getCode(token, inbox)).json.status).toBe("waiting");
  });

  it("stores no code, only which email it was", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    const rows = (await env.DB.prepare("SELECT * FROM code_retries").all()).results;
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toMatch(/482913|k-aaaaaaaa1/);
  });

  it("expires after 10 seconds", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    await env.DB.prepare("UPDATE code_retries SET created_at = ?").bind(new Date(Date.now() - 11_000).toISOString()).run();
    expect((await getCode(token, inbox, "&retry_key=k-aaaaaaaa1")).json.status).toBe("waiting");
  });

  it("does not let another token reuse the key", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    const { owner_key } = await signup("other@example.com");
    expect(owner_key).toBeTruthy();
    const otherToken = (await call("POST", "/v2/tokens", { token: owner_key })).json.token;
    expect((await getCode(otherToken, inbox, "&retry_key=k-aaaaaaaa1")).status).toBe(404);
  });

  it("replays only the very email it stored, never a neighbour", async () => {
    const { token, inbox } = await setup();
    const other = (await call("POST", "/v2/inboxes", { token, body: { for: "acme.com" } })).json;
    await codeMail(other.address, "111111"); // an older row in another inbox
    await codeMail(inbox.address, "482913");
    await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    await codeMail(inbox.address, "582913");
    // Point the stored key at the other inbox's email: the next row after it in this inbox must not be replayed.
    await env.DB.prepare("UPDATE code_retries SET email_id = (SELECT id FROM messages WHERE inbox_id = ?)").bind(other.inbox_id).run();
    const r = await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    expect(r.json.code).not.toBe("482913");
  });

  it("refuses a malformed key", async () => {
    const { token, inbox } = await setup();
    for (const key of ["short", "x".repeat(65), "bad key!"]) {
      const r = await getCode(token, inbox, `&retry_key=${encodeURIComponent(key)}`);
      expect([r.status, r.json.error], key).toEqual([400, "invalid_retry_key"]);
    }
  });

  it("is deleted with its inbox", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    await getCode(token, inbox, "&retry_key=k-aaaaaaaa1");
    await purgeInbox(env, inbox.inbox_id);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM code_retries").first<{ n: number }>())!.n).toBe(0);
  });
});
