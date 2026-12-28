// Each code or link is handed over once, and only to an agent that was waiting for it: mail that arrives long
// after the agent last created the inbox or waited on it is reported, not handed over.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { call, deliver, pass, signup } from "./helpers";

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function setup(body: object = { for: "acme.com" }) {
  const { agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body })).json;
  return { token: agent_token, inbox };
}

const getCode = (token: string, inbox: { inbox_id: string }, query = "wait=0") => call("GET", `/v2/inboxes/${inbox.inbox_id}/code?${query}`, { token });
const list = (token: string, inbox: { inbox_id: string }, query = "") => call("GET", `/v2/inboxes/${inbox.inbox_id}/emails?${query}`, { token });
const codeMail = (to: string, code: string, opts: { env?: Partial<Cloudflare.Env> } = {}) =>
  deliver({ from: "no-reply@acme.com", to, subject: "Your code", text: `Your verification code is ${code}`, auth: pass("acme.com") }, opts);
// As if the agent created the inbox, or last waited on it, `ms` ago.
const lastActive = (inbox: { inbox_id: string }, ms: number) =>
  env.DB.prepare("UPDATE inboxes SET created_at = ?2, last_wait_at = ?2 WHERE id = ?1").bind(inbox.inbox_id, ago(ms)).run();

describe("each code is handed over once", () => {
  it("returns a code once; the next call keeps waiting", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    const first = await getCode(token, inbox);
    expect(first.json).toMatchObject({ status: "found", code: "482913" });
    const again = await getCode(token, inbox);
    expect(again.json.status).toBe("waiting");
    expect(again.text).not.toContain("482913");
  });

  it("returns a resent code after the first was delivered", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "111111");
    expect((await getCode(token, inbox)).json.code).toBe("111111");
    await codeMail(inbox.address, "222222");
    expect((await getCode(token, inbox)).json.code).toBe("222222");
    expect((await getCode(token, inbox)).json.status).toBe("waiting");
  });

  it("never hands over an older code once a newer one was delivered", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "111111");
    await codeMail(inbox.address, "222222");
    expect((await getCode(token, inbox)).json.code).toBe("222222");
    const again = await getCode(token, inbox);
    expect(again.json.status).toBe("waiting");
    expect(again.text).not.toContain("111111");
  });

  it("hands a code to only one of two concurrent waits", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    const both = await Promise.all([getCode(token, inbox, "wait=1"), getCode(token, inbox, "wait=1")]);
    expect(both.filter((r) => r.json.code === "482913")).toHaveLength(1);
    expect(both.map((r) => r.json.status).sort()).toEqual(["found", "waiting"]);
  });

  it("records when the message was delivered", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    const id = (await getCode(token, inbox)).json.email_id;
    const row = await env.DB.prepare("SELECT delivered_at FROM messages WHERE id = ?").bind(id).first<{ delivered_at: string | null }>();
    expect(row!.delivered_at).toMatch(/^\d{4}-/);
  });
});

describe("only to an agent that is waiting", () => {
  it("hands over mail that arrived within the window after the inbox was created", async () => {
    const { token, inbox } = await setup();
    await lastActive(inbox, 10 * MIN); // signing up took 10 minutes
    await codeMail(inbox.address, "482913");
    expect((await getCode(token, inbox)).json).toMatchObject({ status: "found", code: "482913" });
  });

  it("reports mail that arrived long after the last wait once, without its code, then waits for a resend", async () => {
    const { token, inbox } = await setup();
    await lastActive(inbox, 20 * MIN);
    await codeMail(inbox.address, "482913");
    const r = await getCode(token, inbox);
    expect([r.status, r.json.error]).toEqual([409, "arrived_unrequested"]);
    expect(r.json.ignored).toEqual([{ email_id: expect.stringMatching(/^em_/), from_site: "acme.com" }]);
    expect(r.json.ignored_total).toBe(1);
    expect(r.json.next_step).toMatch(/resend/i);
    expect(r.text).not.toContain("482913");
    // Reported once; the call itself reopened the window, so a resend now counts.
    expect((await getCode(token, inbox)).json.status).toBe("waiting");
    await codeMail(inbox.address, "777777");
    expect((await getCode(token, inbox)).json).toMatchObject({ status: "found", code: "777777" });
  });

  it("opens the window again on every wait", async () => {
    const { token, inbox } = await setup();
    await lastActive(inbox, 60 * MIN);
    expect((await getCode(token, inbox)).json.status).toBe("waiting");
    const row = await env.DB.prepare("SELECT last_wait_at FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<{ last_wait_at: string }>();
    expect(Date.now() - Date.parse(row!.last_wait_at)).toBeLessThan(MIN);
    await codeMail(inbox.address, "482913");
    expect((await getCode(token, inbox)).json.code).toBe("482913");
  });

  it("counts mail that arrives during a pending wait, even if the window looked closed when it arrived", async () => {
    const { token, inbox } = await setup();
    const waiting = getCode(token, inbox, "wait=5");
    await new Promise((r) => setTimeout(r, 300));
    await lastActive(inbox, 60 * MIN); // the delivery read the inbox just before the wait marked it
    await codeMail(inbox.address, "482913");
    expect((await waiting).json).toMatchObject({ status: "found", code: "482913" });
  });

  it("wait_for_email opens the window too, but list_emails without wait does not", async () => {
    const { token, inbox } = await setup();
    await lastActive(inbox, 60 * MIN);
    await list(token, inbox);
    const row = () => env.DB.prepare("SELECT last_wait_at FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<{ last_wait_at: string }>();
    expect(Date.now() - Date.parse((await row())!.last_wait_at)).toBeGreaterThan(50 * MIN);
    await list(token, inbox, "wait=1");
    expect(Date.now() - Date.parse((await row())!.last_wait_at)).toBeLessThan(MIN);
  });

  it("takes the window's length from CODE_GRACE_MINUTES", async () => {
    const { token, inbox } = await setup();
    await lastActive(inbox, 5 * MIN);
    await codeMail(inbox.address, "482913", { env: { CODE_GRACE_MINUTES: "2" } });
    expect((await getCode(token, inbox)).json.error).toBe("arrived_unrequested");
  });

  // Rows from before migration 0013 read requested = 0 (the column's default): never handed over again.
  it("never hands over mail stored before the window existed", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    await env.DB.prepare("UPDATE messages SET requested = 0").run();
    await env.DB.prepare("UPDATE inboxes SET last_wait_at = NULL").run();
    expect((await getCode(token, inbox)).json.error).toBe("arrived_unrequested");
  });

  it("uses the inbox's creation time when it was never waited on", async () => {
    const { token, inbox } = await setup();
    await env.DB.prepare("UPDATE inboxes SET last_wait_at = NULL, created_at = ? WHERE id = ?").bind(ago(30 * MIN), inbox.inbox_id).run();
    await codeMail(inbox.address, "482913");
    expect((await getCode(token, inbox)).json.error).toBe("arrived_unrequested");
  });
});

describe("list_emails and wait_for_email are no way around it", () => {
  it("withholds a code wait_for_code already delivered", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    await getCode(token, inbox);
    const r = await list(token, inbox);
    expect(r.json.emails[0]).toMatchObject({ codes: [], links: [], code_withheld: "already_delivered", sender_domain: "acme.com", subject: null });
    expect(r.text).not.toContain("482913");
  });

  it("shows a fresh code once, and then wait_for_code does not hand it over again", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "482913");
    const first = await list(token, inbox);
    expect(first.json.emails[0].codes).toEqual(["482913"]);
    expect(first.json.emails[0]).not.toHaveProperty("code_withheld");
    expect((await list(token, inbox)).json.emails[0]).toMatchObject({ codes: [], code_withheld: "already_delivered" });
    expect((await getCode(token, inbox)).json.status).toBe("waiting");
  });

  it("withholds a code that arrived when nobody was waiting", async () => {
    const { token, inbox } = await setup();
    await lastActive(inbox, 20 * MIN);
    await codeMail(inbox.address, "482913");
    for (const query of ["", "wait=1", "trusted_only=true"]) {
      const r = await list(token, inbox, query);
      expect(r.json.emails[0], query).toMatchObject({ codes: [], links: [], code_withheld: "arrived_unrequested" });
      expect(r.text).not.toContain("482913");
    }
  });

  it("withholds an older code once a newer one was delivered", async () => {
    const { token, inbox } = await setup();
    await codeMail(inbox.address, "111111");
    await codeMail(inbox.address, "222222");
    await getCode(token, inbox);
    const r = await list(token, inbox);
    expect(r.json.emails.map((e: { code_withheld: string }) => e.code_withheld)).toEqual(["already_delivered", "superseded"]);
    expect(r.text).not.toMatch(/111111|222222/);
  });

  it("adds no code_withheld to mail with nothing extracted", async () => {
    const { token, inbox } = await setup();
    await deliver({ from: "hello@acme.com", to: inbox.address, subject: "Welcome", text: "Welcome aboard.", auth: pass("acme.com") });
    const r = await list(token, inbox);
    expect(r.json.emails[0]).not.toHaveProperty("code_withheld");
  });
});
