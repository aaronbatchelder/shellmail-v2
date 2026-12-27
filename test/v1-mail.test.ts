// test/v1-mail.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deliverRaw, pass, rawEmail } from "./helpers";
import { migratedAccount, mailTo, onlyEmailId, v1 } from "./v1-helpers";

describe("GET /api/mail", () => {
  it("lists mail in v1's shape, newest first, with unread_count", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { subject: "First" });
    await mailTo(a.address, { subject: "Second", from: "billing@stripe.com" });
    const r = await v1("GET", "/api/mail", a.token);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ address: a.address, unread_count: 2 });
    expect(r.json.emails.map((e: any) => e.subject)).toEqual(["Second", "First"]);
    expect(r.json.emails[1]).toMatchObject({ from_addr: "no-reply@github.com", from_name: "Sender", is_read: false, is_archived: false, otp_code: "482913", sender_verified: true });
    expect(r.json.emails[1].id).toMatch(/^em_[a-z2-7]{16}$/);
  });

  it("filters unread, leaves archived out, and pages with limit and offset", async () => {
    const a = await migratedAccount();
    for (const s of ["one", "two", "three"]) await mailTo(a.address, { subject: s });
    const [three, two] = (await v1("GET", "/api/mail", a.token)).json.emails.map((e: any) => e.id);
    await v1("PATCH", `/api/mail/${three}`, a.token, { is_read: true });
    await v1("PATCH", `/api/mail/${two}`, a.token, { is_archived: true });
    expect((await v1("GET", "/api/mail?unread=true", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["one"]);
    expect((await v1("GET", "/api/mail?limit=1&offset=1", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["one"]);
    expect((await v1("GET", "/api/mail?archived=true", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["two"]);
    expect((await v1("GET", "/api/mail", a.token)).json.unread_count).toBe(1);
  });

  it("shows unverified mail as v1 did, and says it is unverified", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "ceo@github.com", subject: "Spoofed", verified: false });
    const [e] = (await v1("GET", "/api/mail", a.token)).json.emails;
    expect(e).toMatchObject({ subject: "Spoofed", from_addr: "ceo@github.com", sender_verified: false });
    expect(e.flags).toContain("sender_unverified");
  });

  it("answers 409 for a Full token without an address", async () => {
    const a = await migratedAccount();
    await env.DB.prepare("UPDATE inboxes SET assigned_token = NULL").run();
    expect((await v1("GET", "/api/mail", a.token)).json.code).toBe("no_v1_address");
  });
});

describe("GET /api/mail/:id", () => {
  it("returns the bodies as sent, and never offers hidden text as the code", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { html: `<p>Your code is 482913</p><div style="display:none">Your verification code is 987654</div>` });
    const r = await v1("GET", `/api/mail/${await onlyEmailId()}`, a.token);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ from_addr: "no-reply@github.com", subject: "Your verification code", to_addr: a.address, otp_code: "482913" });
    // Full is raw: the html is as the sender wrote it, hidden part included.
    expect(r.json.body_html).toContain("987654");
    expect(r.json.flags).toContain("hidden_text_removed");
  });

  it("reads mail copied from v1 out of v1_bodies", async () => {
    const a = await migratedAccount();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO messages (id, inbox_id, received_at, from_address, subject, flags_json, body_retained, sender_verified) VALUES ('em_aaaaaaaaaaaaaaaa', ?, '2026-12-20T00:00:00.000Z', 'a@b.com', 'Old', '[\"migrated\"]', 0, 0)").bind(a.inboxId),
      env.DB.prepare("INSERT INTO v1_bodies (message_id, v1_id, body_text, body_html) VALUES ('em_aaaaaaaaaaaaaaaa', 'abc123', 'old text', '<p>old</p>')"),
    ]);
    const r = await v1("GET", "/api/mail/em_aaaaaaaaaaaaaaaa", a.token);
    expect(r.json).toMatchObject({ subject: "Old", body_text: "old text", body_html: "<p>old</p>" });
  });

  it("answers 404 for an unknown id or another address's mail", async () => {
    const a = await migratedAccount();
    const b = await migratedAccount({ local: "other-agent" });
    await mailTo(b.address);
    expect((await v1("GET", "/api/mail/em_bbbbbbbbbbbbbbbb", a.token)).status).toBe(404);
    expect((await v1("GET", `/api/mail/${await onlyEmailId()}`, a.token)).status).toBe(404);
    expect((await v1("GET", "/api/mail/not-an-id", a.token)).status).toBe(404);
  });
});

describe("PATCH and DELETE /api/mail/:id", () => {
  it("sets and clears is_read and is_archived, and refuses anything else", async () => {
    const a = await migratedAccount();
    await mailTo(a.address);
    const id = await onlyEmailId();
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, { is_read: true })).json).toEqual({ ok: true, id, is_read: true, is_archived: false });
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, { is_read: false, is_archived: true })).json).toEqual({ ok: true, id, is_read: false, is_archived: true });
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, { is_read: "yes" })).json.code).toBe("invalid_field");
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, {})).json.code).toBe("nothing_to_update");
  });

  it("deletes the message, its extractions and its raw object, and records copied mail for rollback", async () => {
    const a = await migratedAccount();
    await mailTo(a.address);
    const id = await onlyEmailId();
    expect((await v1("DELETE", `/api/mail/${id}`, a.token)).json).toEqual({ ok: true, id, deleted: true });
    expect((await v1("GET", `/api/mail/${id}`, a.token)).status).toBe(404);
    expect((await env.MAIL.list({ prefix: `${a.inboxId}/` })).objects).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM extractions").first<{ n: number }>())!.n).toBe(0);

    await env.DB.batch([
      env.DB.prepare("INSERT INTO messages (id, inbox_id, received_at, flags_json, body_retained) VALUES ('em_aaaaaaaaaaaaaaaa', ?, '2026-12-20T00:00:00.000Z', '[]', 0)").bind(a.inboxId),
      env.DB.prepare("INSERT INTO v1_bodies (message_id, v1_id, body_text) VALUES ('em_aaaaaaaaaaaaaaaa', 'abc123', 'x')"),
    ]);
    await v1("DELETE", "/api/mail/em_aaaaaaaaaaaaaaaa", a.token);
    expect((await env.DB.prepare("SELECT kind, ref FROM v1_deletions").all()).results).toEqual([{ kind: "mail", ref: "abc123" }]);
  });
});

describe("a Subject the sender's signature does not cover", () => {
  it("is never shown: every v1 view says \"\" (a string, as openapi.json has it)", async () => {
    const a = await migratedAccount();
    const raw = rawEmail({ from: "a@acme.com", to: a.address, subject: "Forged subject 777", text: "Your verification code is 482913", auth: pass("acme.com") })
      .replace("h=from:to:subject:date;", "h=from:to:date;");
    await deliverRaw(a.address, raw);
    const id = await onlyEmailId();
    const views = {
      list: (await v1("GET", "/api/mail", a.token)).json.emails[0].subject,
      search: (await v1("GET", "/api/mail/search?q=acme", a.token)).json.emails[0].subject,
      otp: (await v1("GET", "/api/mail/otp", a.token)).json.subject,
      read: (await v1("GET", `/api/mail/${id}`, a.token)).json.subject,
      threads: (await v1("GET", "/api/mail/threads", a.token)).json.threads[0].subject,
    };
    const tid = (await v1("GET", "/api/mail/threads", a.token)).json.threads[0].thread_id;
    const thread = (await v1("GET", `/api/mail/threads/${tid}`, a.token)).json;
    expect({ ...views, thread: thread.subject, threadMessage: thread.messages[0].subject }).toEqual({ list: "", search: "", otp: "", read: "", threads: "", thread: "", threadMessage: "" });
  });
});
