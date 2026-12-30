// An inbox is bound to the site it is for unless the agent explicitly opts out with any_sender.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { call, deliver, pass, signup } from "./helpers";

const create = (token: string, body?: unknown) => call("POST", "/v2/inboxes", { token, body });
const codeMail = (to: string, domain = "acme.com") =>
  deliver({ from: `no-reply@${domain}`, to, subject: "Code", text: "Your verification code is 482913", auth: pass(domain) });

describe("create_inbox requires `for` by default", () => {
  it("refuses an inbox without `for` or any_sender, saying what to pass", async () => {
    const { agent_token } = await signup();
    for (const body of [undefined, {}, { ttl: "2h" }, { for: null }, { any_sender: false }]) {
      const r = await create(agent_token, body);
      expect([r.status, r.json.error], JSON.stringify(body)).toEqual([400, "for_required"]);
      expect(r.json.message).toMatch(/`for`/);
      expect(r.json.next_step).toContain('{"for": "github.com"}');
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes").first<{ n: number }>())!.n).toBe(0);
  });

  it("creates an inbox for a site, with any_sender false", async () => {
    const { agent_token } = await signup();
    const r = await create(agent_token, { for: "github.com" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ for_domain: "github.com", any_sender: false });
  });

  it("creates an unbound inbox only with an explicit any_sender: true", async () => {
    const { agent_token } = await signup();
    const r = await create(agent_token, { any_sender: true });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ for_domain: null, any_sender: true });
    const row = await env.DB.prepare("SELECT any_sender FROM inboxes WHERE id = ?").bind(r.json.inbox_id).first<{ any_sender: number }>();
    expect(row!.any_sender).toBe(1);
    const listed = (await call("GET", "/v2/inboxes", { token: agent_token })).json.inboxes;
    expect(listed[0]).toMatchObject({ inbox_id: r.json.inbox_id, any_sender: true });
  });

  it("refuses an any_sender that is not a boolean, or one that contradicts `for`", async () => {
    const { agent_token } = await signup();
    for (const any_sender of ["true", 1, {}]) {
      expect((await create(agent_token, { any_sender })).json.error, String(any_sender)).toBe("invalid_any_sender");
    }
    const both = await create(agent_token, { for: "github.com", any_sender: true });
    expect([both.status, both.json.error]).toEqual([400, "invalid_any_sender"]);
  });

  it("counts any verified sender for an any_sender inbox, and says so", async () => {
    const { agent_token: token } = await signup();
    const inbox = (await create(token, { any_sender: true })).json;
    await codeMail(inbox.address, "other.com");
    const r = await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token });
    expect(r.json).toMatchObject({ status: "found", code: "482913" });
    expect(r.json.sender_check).toBe("not checked: inbox created with any_sender");
  });

  it("still honours from_domain on an any_sender inbox", async () => {
    const { agent_token: token } = await signup();
    const inbox = (await create(token, { any_sender: true })).json;
    await codeMail(inbox.address, "other.com");
    const r = await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0&from_domain=acme.com`, { token });
    expect([r.status, r.json.error]).toEqual([409, "ignored_other_domain"]);
  });

  // Rows from before the migration have no `for` and no any_sender flag set by the API: they keep working.
  it("treats an existing inbox without `for` as any_sender", async () => {
    const { agent_token: token } = await signup();
    const inbox = (await create(token, { any_sender: true })).json;
    await env.DB.prepare("UPDATE inboxes SET any_sender = 0 WHERE id = ?").bind(inbox.inbox_id).run();
    const migration = env.TEST_MIGRATIONS.find((m) => m.queries.some((q) => /any_sender/.test(q)))!;
    for (const q of migration.queries.filter((q) => /^\s*UPDATE inboxes\b/.test(q))) await env.DB.prepare(q).run();
    const row = await env.DB.prepare("SELECT any_sender FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<{ any_sender: number }>();
    expect(row!.any_sender).toBe(1);
    await codeMail(inbox.address, "other.com");
    const r = await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token });
    expect(r.json).toMatchObject({ status: "found", code: "482913", sender_check: "not checked: inbox created with any_sender" });
  });
});
