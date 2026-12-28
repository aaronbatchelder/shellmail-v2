import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { call, deliver, pass, signup, inboxBody } from "./helpers";

async function setup(body: object) {
  const { agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: inboxBody(body) })).json;
  return { token: agent_token, inbox };
}

const mail = (to: string, domain: string, code: string, subject = "Code") =>
  deliver({ from: `a@${domain}`, to, subject, text: `Your verification code is ${code}`, auth: pass(domain) });

const get = (token: string, inbox: { inbox_id: string }, path: string) => call("GET", `/v2/inboxes/${inbox.inbox_id}/${path}`, { token });

describe("sender_site", () => {
  it("is the registrable domain of the sender, stored at ingest", async () => {
    const { inbox } = await setup({ for: "acme.com" });
    await mail(inbox.address, "mail.acme.com", "111111");
    await mail(inbox.address, "a.bucket.s3.amazonaws.com", "222222");
    const { results } = await env.DB.prepare("SELECT sender_site FROM messages ORDER BY rowid").all();
    expect(results).toEqual([{ sender_site: "acme.com" }, { sender_site: "bucket.s3.amazonaws.com" }]);
  });

  // x.s3.amazonaws.com ends in .amazonaws.com but is another tenant's site.
  it("keeps other tenants of a shared suffix from hiding the real mail behind a full window", async () => {
    const { token, inbox } = await setup({ for: "amazonaws.com" });
    await mail(inbox.address, "amazonaws.com", "555555", "Real");
    for (let i = 0; i < 201; i++) await mail(inbox.address, "x.s3.amazonaws.com", "666666", "Junk");

    const code = await get(token, inbox, "code?wait=0");
    expect([code.status, code.json.code]).toEqual([200, "555555"]);

    const list = (await get(token, inbox, "emails?trusted_only=true")).json;
    // Listed by id: once its code is handed over, a listing withholds the subject too.
    expect(list.emails.map((e: any) => e.email_id)).toEqual([code.json.email_id]);
    expect(list.has_more).toBe(false);

    const forward = (await get(token, inbox, "emails?trusted_only=true&after=start")).json;
    expect(forward.emails.map((e: any) => e.email_id)).toEqual([code.json.email_id]);
    expect(forward.has_more).toBe(false);
    const next = (await get(token, inbox, `emails?trusted_only=true&after=${forward.latest_email_id}`)).json;
    expect(next).toEqual({ emails: [], has_more: false, latest_email_id: forward.latest_email_id });
  });

  it("does not trust a row stored before the column existed", async () => {
    const { token, inbox } = await setup({ for: "acme.com" });
    await mail(inbox.address, "acme.com", "777777");
    await env.DB.prepare("UPDATE messages SET sender_site = NULL").run();
    expect((await get(token, inbox, "emails?trusted_only=true")).json.emails).toEqual([]);
    expect((await get(token, inbox, "emails")).json.emails[0]).toMatchObject({ withheld: "other_domain" });
    const r = await get(token, inbox, "code?wait=0");
    expect(r.status).toBe(409);
    expect(r.text).not.toContain("777777");
  });
});
