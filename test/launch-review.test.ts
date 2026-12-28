// Fixes from the review of the launch-safety change: subjects of withheld mail, rows from before the
// migrations, delivery order under races, and any_sender as stored.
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
// The code is in the subject as well as the body.
const subjectCode = (to: string, code: string, subject = `${code} is your Acme code`) =>
  deliver({ from: "no-reply@acme.com", to, subject, text: `Your verification code is ${code}`, auth: pass("acme.com") });

describe("withheld mail never shows its subject", () => {
  it("already_delivered", async () => {
    const { token, inbox } = await setup();
    await subjectCode(inbox.address, "482913");
    expect((await getCode(token, inbox)).json).toMatchObject({ code: "482913", subject: "482913 is your Acme code" });
    const r = await list(token, inbox);
    expect(r.json.emails[0]).toMatchObject({ code_withheld: "already_delivered", subject: null });
    expect(r.text).not.toContain("482913");
  });

  it("superseded", async () => {
    const { token, inbox } = await setup();
    await subjectCode(inbox.address, "111111");
    await subjectCode(inbox.address, "222222");
    await getCode(token, inbox);
    const r = await list(token, inbox);
    expect(r.json.emails.map((e: { subject: string | null }) => e.subject)).toEqual([null, null]);
    expect(r.text).not.toMatch(/111111|222222/);
  });

  it("arrived_unrequested", async () => {
    const { token, inbox } = await setup();
    await env.DB.prepare("UPDATE inboxes SET created_at = ? WHERE id = ?").bind(ago(60 * MIN), inbox.inbox_id).run();
    await subjectCode(inbox.address, "482913");
    for (const query of ["", "wait=1"]) {
      const r = await list(token, inbox, query);
      expect(r.json.emails[0]).toMatchObject({ code_withheld: "arrived_unrequested", subject: null });
      expect(r.text).not.toContain("482913");
    }
    expect((await getCode(token, inbox)).text).not.toContain("482913");
  });

  it("unrequested mail with nothing extracted (the code may be in a form the extractor missed)", async () => {
    const { token, inbox } = await setup();
    await env.DB.prepare("UPDATE inboxes SET created_at = ? WHERE id = ?").bind(ago(60 * MIN), inbox.inbox_id).run();
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Acme: four-eight-two-nine", text: "Welcome aboard", auth: pass("acme.com") });
    const r = await list(token, inbox);
    expect(r.json.emails[0]).toMatchObject({ subject: null });
    expect(r.json.emails[0].code_withheld).toBeUndefined();
    expect(r.text).not.toContain("four-eight");
  });

  it("requested mail with nothing extracted keeps its subject", async () => {
    const { token, inbox } = await setup();
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Welcome to Acme", text: "Welcome aboard", auth: pass("acme.com") });
    expect((await list(token, inbox)).json.emails[0]).toMatchObject({ subject: "Welcome to Acme" });
  });

  it("held_for_owner", async () => {
    const { token, inbox } = await setup();
    await subjectCode(inbox.address, "482913", "482913 is your Acme device verification code");
    const r = await list(token, inbox);
    expect(r.json.emails[0]).toMatchObject({ code_withheld: "held_for_owner", subject: null });
    expect(r.text).not.toContain("482913");
    expect((await getCode(token, inbox)).text).not.toContain("482913");
  });
});

describe("rows from before the migrations", () => {
  // A row written without the new columns, as one stored before migration 0013 reads after it.
  it("never hands over a code stored before the window existed", async () => {
    const { token, inbox } = await setup();
    await env.DB
      .prepare("INSERT INTO messages (id, inbox_id, received_at, sender_domain, sender_site, sender_verified, subject) VALUES ('em_legacyaaaaaaaaaaa', ?, ?, 'acme.com', 'acme.com', 1, 'Code')")
      .bind(inbox.inbox_id, ago(24 * 60 * MIN))
      .run();
    await env.DB.prepare("INSERT INTO extractions (id, message_id, kind, value) VALUES ('ex_legacy', 'em_legacyaaaaaaaaaaa', 'code', '482913')").run();
    const r = await getCode(token, inbox);
    expect(r.json.status).not.toBe("found");
    expect(r.text).not.toContain("482913");
    expect((await list(token, inbox)).text).not.toContain("482913");
  });
});

describe("delivery order", () => {
  it("lets one list_emails hand over only the newest code; older ones are superseded", async () => {
    const { token, inbox } = await setup();
    await subjectCode(inbox.address, "111111", "First");
    await subjectCode(inbox.address, "222222", "Second");
    const r = await list(token, inbox);
    expect(r.json.emails.map((e: { codes: string[]; code_withheld?: string }) => [e.codes, e.code_withheld ?? null])).toEqual([
      [["222222"], null],
      [[], "superseded"],
    ]);
  });

  it("never delivers an older message once a newer one was delivered, even by a call that read before it", async () => {
    const { token, inbox } = await setup();
    await subjectCode(inbox.address, "111111", "First");
    await subjectCode(inbox.address, "222222", "Second");
    // A racing call delivered the newer one between this call's read and its claim of the older one.
    const { claimDelivery } = await import("../src/api/inboxes");
    const ids = (await env.DB.prepare("SELECT id, subject FROM messages ORDER BY rowid").all<{ id: string; subject: string }>()).results;
    expect((await claimDelivery(env.DB, inbox.inbox_id, [ids[1]!.id])).size).toBe(1);
    expect((await claimDelivery(env.DB, inbox.inbox_id, [ids[0]!.id])).size).toBe(0);
  });
});

describe("any_sender as stored", () => {
  it("is read from the inbox row", async () => {
    const { token, inbox } = await setup({ any_sender: true });
    expect((await call("GET", "/v2/inboxes", { token })).json.inboxes[0].any_sender).toBe(true);
    // The stored flag decides, even beside a site (not a state the API creates).
    await env.DB.prepare("UPDATE inboxes SET for_domain = 'acme.com' WHERE id = ?").bind(inbox.inbox_id).run();
    expect((await call("GET", "/v2/inboxes", { token })).json.inboxes[0].any_sender).toBe(true);
    await env.DB.prepare("UPDATE inboxes SET any_sender = 0 WHERE id = ?").bind(inbox.inbox_id).run();
    expect((await call("GET", "/v2/inboxes", { token })).json.inboxes[0].any_sender).toBe(false);
    // A row from before migration 0012 without a site counts as any_sender.
    await env.DB.prepare("UPDATE inboxes SET for_domain = NULL WHERE id = ?").bind(inbox.inbox_id).run();
    expect((await call("GET", "/v2/inboxes", { token })).json.inboxes[0].any_sender).toBe(true);
  });

  it("is what sender_check reports", async () => {
    const { token, inbox } = await setup({ any_sender: true });
    await deliver({ from: "a@other.com", to: inbox.address, subject: "Code", text: "Your verification code is 482913", auth: pass("other.com") });
    expect((await getCode(token, inbox)).json.sender_check).toBe("not checked: inbox created with any_sender");
  });
});

describe("next steps", () => {
  it("held_for_owner tells the agent to tell its human, without the owner key", async () => {
    const { token, inbox } = await setup();
    await subjectCode(inbox.address, "482913", "Please verify your device");
    const r = await getCode(token, inbox);
    expect(r.json.error).toBe("held_for_owner");
    expect(r.json.next_step).toMatch(/tell your human; they can review it in their ShellMail account/i);
    expect(r.json.next_step).not.toMatch(/owner key|\/raw/);
  });

  it("no_code_found does not mention the owner key", async () => {
    const { token, inbox } = await setup();
    await deliver({ from: "hello@acme.com", to: inbox.address, subject: "Welcome", text: "Welcome aboard.", auth: pass("acme.com") });
    const r = await getCode(token, inbox);
    expect(r.json.error).toBe("no_code_found");
    expect(r.json.next_step).not.toMatch(/owner key|\/raw/);
  });
});
