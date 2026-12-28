// Signature conditions, through delivery and the API.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { call, deliverRaw, pass, rawEmail, signup } from "./helpers";

async function setup() {
  const { agent_token } = await signup();
  const create = async () => (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } })).json;
  return { token: agent_token, create };
}

const genuine = (to: string) => rawEmail({ from: "a@acme.com", to, subject: "Code", text: "Your verification code is 482913", auth: pass("acme.com") });

const get = (token: string, inbox: { inbox_id: string }, path: string) => call("GET", `/v2/inboxes/${inbox.inbox_id}/${path}`, { token });

const authOf = async (inboxId: string) =>
  JSON.parse((await env.DB.prepare("SELECT auth_json FROM messages WHERE inbox_id = ?").bind(inboxId).first<{ auth_json: string }>())!.auth_json);

async function expectWithheld(token: string, inbox: { inbox_id: string }) {
  const listed = await get(token, inbox, "emails");
  expect(listed.json.emails[0]).toMatchObject({ withheld: "sender_unverified", sender_verified: false });
  const code = await get(token, inbox, "code?wait=0");
  expect([code.status, code.json.error]).toEqual([409, "ignored_unverified"]);
  expect(listed.text + code.text).not.toMatch(/482913|recipient_unbound/);
}

describe("partly signed mail", () => {
  it("is withheld when the signature has l=", async () => {
    const { token, create } = await setup();
    const inbox = await create();
    await deliverRaw(inbox.address, genuine(inbox.address).replace("h=from:to:subject:date;", "h=from:to:subject:date; l=5;"));
    await expectWithheld(token, inbox);
  });
});

describe("unsigned subject", () => {
  const mail = (to: string, h: string) =>
    rawEmail({ from: "a@acme.com", to, subject: "Your verification code is 111111", text: "Your verification code is 482913", auth: pass("acme.com") })
      .replace("h=from:to:subject:date;", `h=${h};`);

  it.each([
    ["from:to:date", ["482913"], null],
    ["from:to:subject:date", ["111111"], "Your verification code is 111111"],
  ])("shows the subject and takes codes from it only if h= covers it (%s)", async (h, codes, subject) => {
    const { token, create } = await setup();
    // Each code is handed over once: one inbox to list, one to wait on.
    const inbox = await create();
    const waited = await create();
    await deliverRaw(inbox.address, mail(inbox.address, h));
    await deliverRaw(waited.address, mail(waited.address, h));
    const [email] = (await get(token, inbox, "emails")).json.emails;
    expect(email.sender_verified).toBe(true);
    expect([...email.codes].sort()).toEqual(codes);
    expect(email.subject).toBe(subject);
    const found = await get(token, waited, "code?wait=0");
    expect([found.status, found.json.code, found.json.subject]).toEqual([200, codes[0], subject]);
  });
});

describe("repeated headers", () => {
  it("is withheld with a second Subject", async () => {
    const { token, create } = await setup();
    const inbox = await create();
    await deliverRaw(inbox.address, genuine(inbox.address).replace("Subject: Code", "Subject: Added later\r\nSubject: Code"));
    await expectWithheld(token, inbox);
  });
});

describe("expired signature", () => {
  it("is withheld when x= is before the time of receipt", async () => {
    const { token, create } = await setup();
    const inbox = await create();
    const expired = Math.floor(Date.now() / 1000) - 60;
    await deliverRaw(inbox.address, genuine(inbox.address).replace("h=from:to:subject:date;", `h=from:to:subject:date; x=${expired};`));
    await expectWithheld(token, inbox);
  });
});

describe("replayed mail", () => {
  it("is withheld from another inbox than the one it was addressed to", async () => {
    const { token, create } = await setup();
    const first = await create();
    const second = await create();
    const source = genuine(first.address);
    await deliverRaw(first.address, source);
    await deliverRaw(second.address, source);
    expect((await get(token, first, "code?wait=0")).json.code).toBe("482913");
    await expectWithheld(token, second);
    expect((await authOf(second.inbox_id)).unverified_reason).toBe("recipient_unbound");
  });
});

describe("smuggled headers", () => {
  it("is withheld when a line ends the header block early", async () => {
    const { token, create } = await setup();
    const inbox = await create();
    await deliverRaw(inbox.address, genuine(inbox.address).replace("MIME-Version: 1.0", "Note from bank\r\nMIME-Version: 1.0"));
    await expectWithheld(token, inbox);
    expect((await authOf(inbox.inbox_id)).unverified_reason).toBe("header_malformed");
  });
});
