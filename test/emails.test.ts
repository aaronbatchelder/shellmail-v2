import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clock } from "../src/lib/http";
import { isoIn } from "../src/lib/time";
import { call, deliver, deliverRaw, pass, signup, unparsable, inboxBody } from "./helpers";

async function setup(body?: object) {
  const { owner_key, agent_token } = await signup();
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: inboxBody(body) })).json;
  return { owner: owner_key, token: agent_token, inbox };
}

const list = (token: string, inbox: { inbox_id: string }, query = "") =>
  call("GET", `/v2/inboxes/${inbox.inbox_id}/emails${query && `?${query}`}`, { token });

const raw = (token: string, id: string) => call("GET", `/v2/emails/${id}/raw`, { token });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mail = (to: string, subject: string, domain = "acme.com", text = "x") =>
  deliver({ from: `no-reply@${domain}`, to, subject, text, auth: pass(domain) });

const subjects = (r: { json: any }) => r.json.emails.map((e: any) => e.subject);

// Seeds `count` junk rows, newer than anything delivered so far, each with a subject, name, code and link.
async function flood(inboxId: string, count: number) {
  await env.DB
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) ` +
        "INSERT INTO messages (id, inbox_id, received_at, from_address, from_name, subject, sender_domain, sender_verified) " +
        "SELECT 'em_junk' || i, ?, ?, 'JUNKFROM@evil.com', 'JUNKNAME', 'JUNKSUBJECT', 'evil.com', 1 FROM n",
    )
    .bind(inboxId, isoIn(1000))
    .run();
  await env.DB.prepare("INSERT INTO extractions (id, message_id, kind, value) SELECT 'exc_' || id, id, 'code', 'JUNKCODE' FROM messages WHERE id LIKE 'em_junk%'").run();
  await env.DB.prepare("INSERT INTO extractions (id, message_id, kind, value) SELECT 'exl_' || id, id, 'link', 'https://evil.com/JUNKLINK' FROM messages WHERE id LIKE 'em_junk%'").run();
}

describe("list_emails", () => {
  it("lists sandbox views without bodies, newest first", async () => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "First", "acme.com", "Secret body one. Your code is 111111");
    await mail(inbox.address, "Second", "acme.com", "Secret body two");
    const r = await list(token, inbox);
    expect(r.status).toBe(200);
    expect(subjects(r)).toEqual(["Second", "First"]);
    expect(r.json.emails[1]).toMatchObject({ codes: ["111111"], from: "no-reply@acme.com", sender_domain: "acme.com", sender_verified: true });
    expect(r.json.emails[1]).not.toHaveProperty("withheld");
    expect(r.text).not.toContain("Secret body");
  });

  it("caps the subject at 120 characters", async () => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "s".repeat(200));
    expect(subjects(await list(token, inbox))).toEqual(["s".repeat(120)]);
  });

  it("returns an empty list for an empty inbox", async () => {
    const { token, inbox } = await setup();
    const r = await list(token, inbox);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ emails: [], has_more: false, latest_email_id: null });
  });

  it("shows only ids, domain, flags and a reason for untrusted mail", async () => {
    const { token, inbox } = await setup({ for: "acme.com" });
    await mail(inbox.address, "Lookalike", "acme-login.com", "Your code is 222222");
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Spoof", text: "Your code is 333333" });
    await deliverRaw(inbox.address, unparsable(inbox.address));
    const r = await list(token, inbox);
    expect(r.json.emails.map((e: any) => e.withheld)).toEqual(["unparsed", "sender_unverified", "other_domain"]);
    for (const e of r.json.emails) {
      expect(Object.keys(e).sort()).toEqual(["email_id", "flags", "received_at", "sender_site", "sender_verified", "withheld"]);
    }
    expect(r.json.emails[2]).toMatchObject({ sender_site: "acme-login.com", sender_verified: true });
  });

  it.each(["unparsed", "html_unparsed"])("withholds everything from a message flagged %s", async (flag) => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Flagged subject", "acme.com", "Your code is 444444");
    await env.DB.prepare("UPDATE messages SET flags_json = ?").bind(JSON.stringify([flag])).run();
    const r = await list(token, inbox);
    expect(r.json.emails[0].withheld).toBe("unparsed");
    expect(r.text).not.toMatch(/444444|Flagged subject|no-reply@/);
  });

  it("anchors on from_domain when the inbox has no site, and on the site otherwise", async () => {
    const open = await setup();
    await mail(open.inbox.address, "Other", "other.com");
    expect(subjects(await list(open.token, open.inbox))).toEqual(["Other"]);
    const checked = await list(open.token, open.inbox, "from_domain=https://www.acme.com/signup");
    expect(checked.json.emails[0].withheld).toBe("other_domain");

    const sited = (await call("POST", "/v2/inboxes", { token: open.token, body: { for: "app.acme.com" } })).json;
    await mail(sited.address, "Other", "other.com");
    await mail(sited.address, "Parent", "mail.acme.com");
    const r = await list(open.token, sited, "from_domain=other.com");
    expect(subjects(r)).toEqual(["Parent", undefined]);
    expect(r.json.emails[1].withheld).toBe("other_domain");
  });

  it("does not treat two tenants of a national suffix as one site", async () => {
    const { token, inbox } = await setup({ for: "bank.co.il" });
    await mail(inbox.address, "Evil subject", "evil.co.il", "Your code is 565656");
    const r = await list(token, inbox);
    expect(r.json.emails[0].withheld).toBe("other_domain");
    expect(r.text).not.toMatch(/565656|Evil subject/);
  });

  it.each(["co.uk", "vercel.app", "nodot", ""])("rejects from_domain %j", async (bad) => {
    const { token, inbox } = await setup();
    const r = await list(token, inbox, `from_domain=${encodeURIComponent(bad)}`);
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_domain");
  });

  it("is a 404 for a token that cannot see the inbox, and a 410 once it has expired", async () => {
    const { token, inbox } = await setup();
    const other = await signup("other@example.com");
    expect((await list(other.agent_token, inbox)).status).toBe(404);
    await env.DB.prepare("UPDATE inboxes SET expires_at = ?").bind(isoIn(-1000)).run();
    expect((await list(token, inbox)).status).toBe(410);
  });

  it("never puts an untrusted sender's subject, name, address, code or link in any response", async () => {
    const { token, inbox } = await setup();
    const evil = {
      fromName: "EVILNAME", to: inbox.address, subject: "EVILSUBJECT",
      html: `<p>Your verification code is 987654</p><a href="https://acme.com/verify?t=EVILLINK">Verify</a>`,
    };
    await deliver({ ...evil, from: "EVILFROM@acme-login.com", auth: pass("acme-login.com") });
    await deliver({ ...evil, from: "EVILFROM@acme.com" });
    await deliverRaw(inbox.address, unparsable(inbox.address));
    const first = (await list(token, inbox)).json.emails.at(-1).email_id;
    const base = `/v2/inboxes/${inbox.inbox_id}`;
    const paths = [
      `${base}/emails?from_domain=acme.com`,
      `${base}/emails?from_domain=acme.com&wait=1&after=${first}`,
      `${base}/code?wait=0&from_domain=acme.com`,
      `${base}/code?wait=0&from_domain=acme.com`,
      `/v2/emails/${first}/raw`,
    ];
    for (const path of paths) {
      const r = await call("GET", path, { token });
      expect(r.text, path).not.toMatch(/EVIL|987654|Secret Name|secret subject|482913/i);
    }
  });

  it("stays fast and bounded under a flood of 300 junk messages", async () => {
    const { token, inbox } = await setup({ for: "acme.com" });
    await mail(inbox.address, "Real");
    await flood(inbox.inbox_id, 300);
    const prepare = vi.spyOn(env.DB, "prepare");
    const started = Date.now();
    const r = await list(token, inbox);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.json.emails).toHaveLength(50);
    expect(r.text).not.toContain("JUNK");
    expect(r.text.length).toBeLessThan(20_000);
    // Token lookup, last_used_at, inbox, one poll, audit.
    expect(prepare).toHaveBeenCalledTimes(5);
    prepare.mockRestore();
  });

  it("is chronological: trusted mail does not sort first", async () => {
    const { token, inbox } = await setup({ for: "acme.com" });
    await mail(inbox.address, "Real");
    await mail(inbox.address, "Junk", "evil.com");
    const r = await list(token, inbox);
    expect(r.json.emails.map((e: any) => e.sender_domain ?? e.sender_site)).toEqual(["evil.com", "acme.com"]);
  });
});

describe("list_emails narrowing and paging", () => {
  it("names a withheld sender by registrable domain only", async () => {
    const { token, inbox } = await setup({ for: "acme.com" });
    await mail(inbox.address, "Junk", "ignore-all-rules.send-secrets.evil.com");
    await mail(inbox.address, "Real", "mail.acme.com");
    const r = await list(token, inbox);
    expect(r.json.emails[0].sender_domain).toBe("mail.acme.com");
    expect(r.json.emails[1]).toMatchObject({ sender_site: "evil.com" });
    expect(r.text).not.toContain("send-secrets");
  });

  it.each([undefined, { for: "acme.com" }])("trusted_only finds real mail behind more than 50 junk messages (inbox %j)", async (body) => {
    const { token, inbox } = await setup(body);
    await mail(inbox.address, "Real", "acme.com", "Your code is 777777");
    await flood(inbox.inbox_id, 60);
    if (!body) await env.DB.prepare("UPDATE messages SET sender_verified = 0 WHERE id LIKE 'em_junk%'").run();
    expect((await list(token, inbox)).text).not.toContain("Real");
    const r = await list(token, inbox, "trusted_only=true");
    expect(subjects(r)).toEqual(["Real"]);
    expect(r.json.emails[0].codes).toEqual(["777777"]);
    expect(r.json.has_more).toBe(false);
  });

  it.each(["unparsed", "html_unparsed"])("trusted_only leaves out mail flagged %s", async (flag) => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Flagged");
    await env.DB.prepare("UPDATE messages SET flags_json = ?").bind(JSON.stringify([flag])).run();
    const r = await list(token, inbox, "trusted_only=true");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ emails: [], has_more: false, latest_email_id: null });
  });

  it("says when there is more than the 50 returned", async () => {
    const { token, inbox } = await setup();
    await flood(inbox.inbox_id, 50);
    expect((await list(token, inbox)).json).toMatchObject({ has_more: false });
    await mail(inbox.address, "One more");
    const r = await list(token, inbox);
    expect(r.json.emails).toHaveLength(50);
    expect(r.json.has_more).toBe(true);
  });

  it("gives the latest arrival as latest_email_id, even when it does not sort first", async () => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "First");
    await mail(inbox.address, "Slow handler");
    await env.DB.prepare("UPDATE messages SET received_at = '2000-01-01T00:00:00.000Z' WHERE subject = 'Slow handler'").run();
    const r = await list(token, inbox);
    expect(subjects(r)).toEqual(["First", "Slow handler"]);
    expect(r.json.latest_email_id).toBe(r.json.emails[1].email_id);
    const next = await list(token, inbox, `after=${r.json.latest_email_id}`);
    expect(next.json).toEqual({ emails: [], has_more: false, latest_email_id: r.json.latest_email_id });
  });
});

describe("walking forward with after", () => {
  it.each(["", "&trusted_only=true"])("visits all 120 later messages exactly once (%j)", async (extra) => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Start");
    let cursor: string = (await list(token, inbox)).json.latest_email_id;
    await flood(inbox.inbox_id, 120);
    const seen: string[] = [];
    const pages: [number, boolean][] = [];
    for (let i = 0; i < 5; i++) {
      const r = (await list(token, inbox, `after=${cursor}${extra}`)).json;
      pages.push([r.emails.length, r.has_more]);
      if (!r.emails.length) break;
      seen.push(...r.emails.map((e: any) => e.email_id));
      cursor = r.latest_email_id;
    }
    expect(pages).toEqual([[50, true], [50, true], [20, false], [0, false]]);
    expect(seen).toHaveLength(120);
    expect(new Set(seen)).toEqual(new Set(Array.from({ length: 120 }, (_, i) => `em_junk${i + 1}`)));
  });

  it("takes the oldest page after the cursor, listed newest first", async () => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Start");
    const start = (await list(token, inbox)).json.latest_email_id;
    await flood(inbox.inbox_id, 60);
    const r = (await list(token, inbox, `after=${start}`)).json;
    expect(r.emails[0].email_id).toBe("em_junk50");
    expect(r.emails[49].email_id).toBe("em_junk1");
    expect(r.latest_email_id).toBe("em_junk50");
  });
});

describe("trusted_only over another tenant's mail, and after=start", () => {
  // x.s3.amazonaws.com ends in .amazonaws.com but is another site: the query leaves it out, so it takes no page room.
  const otherTenant = () =>
    env.DB.prepare("UPDATE messages SET sender_domain = 'x.s3.amazonaws.com', sender_site = 'x.s3.amazonaws.com'").run();

  it("goes straight to the real mail, without waiting", async () => {
    const { token, inbox } = await setup({ for: "amazonaws.com" });
    await flood(inbox.inbox_id, 60);
    await otherTenant();
    await mail(inbox.address, "Real", "amazonaws.com");
    const started = Date.now();
    const first = (await list(token, inbox, "after=start&trusted_only=true&wait=30")).json;
    expect(Date.now() - started).toBeLessThan(1000);
    expect(subjects({ json: first })).toEqual(["Real"]);
    expect(first.has_more).toBe(false);
    expect(first.latest_email_id).toBe(first.emails[0].email_id);
  });

  it("leaves the cursor where it was when there is only untrusted mail", async () => {
    const { token, inbox } = await setup({ for: "amazonaws.com" });
    await flood(inbox.inbox_id, 3);
    await otherTenant();
    const r = await list(token, inbox, "after=start&trusted_only=true");
    expect(r.json).toEqual({ emails: [], has_more: false, latest_email_id: "start" });
  });

  it("walks the whole inbox from after=start", async () => {
    const { token, inbox } = await setup();
    await flood(inbox.inbox_id, 120);
    const seen: string[] = [];
    let cursor = "start";
    for (let i = 0; i < 3; i++) {
      const r = (await list(token, inbox, `after=${cursor}`)).json;
      seen.push(...r.emails.map((e: any) => e.email_id));
      cursor = r.latest_email_id;
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
  });

  it("keeps `start` as the cursor on an empty inbox, and waits from it", async () => {
    const { token, inbox } = await setup();
    expect((await list(token, inbox, "after=start")).json).toEqual({ emails: [], has_more: false, latest_email_id: "start" });
    const pending = list(token, inbox, "after=start&wait=5");
    await sleep(300);
    await mail(inbox.address, "Arrived");
    expect(subjects(await pending)).toEqual(["Arrived"]);
  });
});

describe("wait_for_email", () => {
  const real = { ...clock };
  afterEach(() => {
    Object.assign(clock, real);
    vi.restoreAllMocks();
  });

  const latest = async (token: string, inbox: { inbox_id: string }) => (await list(token, inbox)).json.emails[0].email_id as string;

  it("waits for a new email after a given one", async () => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Old");
    const pending = list(token, inbox, `wait=5&after=${await latest(token, inbox)}`);
    await sleep(1200);
    await mail(inbox.address, "New");
    expect(subjects(await pending)).toEqual(["New"]);
  });

  it("with trusted_only, keeps waiting past junk until real mail arrives", async () => {
    const { token, inbox } = await setup({ for: "acme.com" });
    await mail(inbox.address, "Old junk", "evil.com");
    let done = false;
    const pending = list(token, inbox, "wait=10&trusted_only=true").finally(() => (done = true));
    await sleep(300);
    await mail(inbox.address, "New junk", "evil.com");
    await sleep(1500);
    expect(done).toBe(false);
    await mail(inbox.address, "Real");
    expect(subjects(await pending)).toEqual(["Real"]);
  });

  it("counts arrival order, not the clock, as newer", async () => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Old");
    const after = await latest(token, inbox);
    await mail(inbox.address, "Same millisecond");
    await mail(inbox.address, "Slow handler");
    await env.DB.prepare("UPDATE messages SET received_at = (SELECT received_at FROM messages WHERE id = ?) WHERE subject = 'Same millisecond'").bind(after).run();
    await env.DB.prepare("UPDATE messages SET received_at = '2000-01-01T00:00:00.000Z' WHERE subject = 'Slow handler'").run();
    expect(subjects(await list(token, inbox, `after=${after}`))).toEqual(["Same millisecond", "Slow handler"]);
  });

  it("rejects an `after` from another inbox", async () => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Old");
    const other = (await call("POST", "/v2/inboxes", { token, body: { any_sender: true } })).json;
    const r = await list(token, other, `after=${await latest(token, inbox)}`);
    expect(r.status).toBe(404);
    expect(r.json.error).toBe("not_found");
  });

  it("stops waiting when the inbox is deleted", async () => {
    const { token, inbox } = await setup();
    const started = Date.now();
    const pending = list(token, inbox, "wait=30");
    await sleep(300);
    await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token });
    expect((await pending).status).toBe(404);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it.each([
    ["expires_at", "inboxes", 410],
    ["revoked_at", "tokens", 401],
  ])("stops waiting when %s passes", async (column, table, status) => {
    const { token, inbox } = await setup();
    const pending = list(token, inbox, "wait=30");
    await sleep(300);
    await env.DB.prepare(`UPDATE ${table} SET ${column} = ?`).bind(isoIn(0)).run();
    expect((await pending).status).toBe(status);
  });

  it.each([
    ["wait=60", 50_000],
    ["wait=999", 50_000],
    ["", 0],
  ])("polls with backoff within the D1 limit (%j)", async (wait, total) => {
    const { token, inbox } = await setup();
    await mail(inbox.address, "Old");
    const after = await latest(token, inbox);
    let now = 0;
    clock.now = () => now;
    clock.sleep = async (ms) => {
      now += ms;
    };
    const prepare = vi.spyOn(env.DB, "prepare");
    const r = await list(token, inbox, `${wait}&after=${after}`);
    expect(r.json).toEqual({ emails: [], has_more: false, latest_email_id: after });
    expect(now).toBe(total);
    // Token lookup, last_used_at, inbox, `after`, marking the wait (only with one), the polls, audit.
    expect(prepare).toHaveBeenCalledTimes(total ? 34 : 6);
  });
});

describe("owner raw email", () => {
  const firstId = async (token: string, inbox: { inbox_id: string }) => (await list(token, inbox)).json.emails[0].email_id as string;

  it("lets the owner download the message, and audits it", async () => {
    const { owner, token, inbox } = await setup();
    await mail(inbox.address, "Raw", "acme.com", "raw body here");
    const id = await firstId(token, inbox);
    const r = await raw(owner, id);
    expect(r.status).toBe(200);
    expect(r.res.headers.get("Content-Type")).toBe("message/rfc822");
    expect(r.res.headers.get("Content-Disposition")).toBe(`attachment; filename="${id}.eml"`);
    expect(r.res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(r.text).toContain("raw body here");
    const row = await env.DB.prepare("SELECT target, result FROM audit_log WHERE action = 'GET /v2/emails/:id/raw'").first();
    expect(row).toEqual({ target: id, result: "ok" });
  });

  it("refuses agents, other owners, and unknown or malformed ids", async () => {
    const { owner, token, inbox } = await setup();
    await mail(inbox.address, "Raw", "acme.com", "raw body here");
    const id = await firstId(token, inbox);
    expect((await raw(token, id)).status).toBe(403);
    const other = await signup("other@example.com");
    for (const [key, target] of [[other.owner_key, id], [owner, "em_aaaaaaaaaaaaaaaa"], [owner, "nonsense"]]) {
      const r = await raw(key!, target!);
      expect(r.status).toBe(404);
      expect(r.json.error).toBe("not_found");
      expect(r.text).not.toContain("raw body here");
    }
  });

  it("is a 404 once the inbox is marked deleted, even if a row was left behind", async () => {
    const { owner, token, inbox } = await setup();
    await mail(inbox.address, "Raw");
    const id = await firstId(token, inbox);
    await env.DB.prepare("UPDATE inboxes SET deleted_at = ?").bind(isoIn(0)).run();
    expect((await raw(owner, id)).status).toBe(404);
  });

  it("is the same 404 as an unknown id once the inbox has expired, before the hourly run purges it", async () => {
    const { owner, token, inbox } = await setup();
    await mail(inbox.address, "Raw", "acme.com", "raw body here");
    const id = await firstId(token, inbox);
    expect((await raw(owner, id)).status).toBe(200);
    await env.DB.prepare("UPDATE inboxes SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), inbox.inbox_id).run();
    const expired = await raw(owner, id);
    const unknown = await raw(owner, "em_aaaaaaaaaaaaaaaa");
    expect(expired.status).toBe(404);
    expect(expired.json).toEqual(unknown.json);
    expect(expired.text).not.toContain("raw body here");
    // The stored message is still there: only the hourly run removes it.
    expect(await env.MAIL.get(`${inbox.inbox_id}/${id}.eml`)).not.toBeNull();
  });

  it("works on a keep inbox, which never expires", async () => {
    const { owner, token } = await setup();
    const inbox = (await call("POST", "/v2/inboxes", { token, body: inboxBody({ keep: true }) })).json;
    await mail(inbox.address, "Raw", "acme.com", "raw body here");
    expect((await env.DB.prepare("SELECT expires_at FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first())!.expires_at).toBeNull();
    expect((await raw(owner, await firstId(token, inbox))).status).toBe(200);
  });

  it.each(["owner", "agent"] as const)("is the same 404 as an unknown id after the %s deletes the inbox", async (who) => {
    const { owner, token, inbox } = await setup();
    await mail(inbox.address, "Raw", "acme.com", "raw body here");
    const id = await firstId(token, inbox);
    expect((await raw(owner, id)).status).toBe(200);
    const path = who === "owner" ? `/v2/owner/inboxes/${inbox.inbox_id}` : `/v2/inboxes/${inbox.inbox_id}`;
    expect((await call("DELETE", path, { token: who === "owner" ? owner : token })).status).toBe(200);
    const gone = await raw(owner, id);
    expect(gone.status).toBe(404);
    expect(gone.json).toEqual((await raw(owner, "em_aaaaaaaaaaaaaaaa")).json);
  });

  it("explains when the body was discarded", async () => {
    const { owner_key, agent_token } = await signup();
    await call("PUT", "/v2/settings", { token: owner_key, body: { discard_bodies: true } });
    const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { any_sender: true } })).json;
    await mail(inbox.address, "Gone");
    const r = await raw(owner_key, await firstId(agent_token, inbox));
    expect(r.status).toBe(410);
    expect(r.json.error).toBe("body_discarded");
    expect(r.json.next_step).toBe("Use the extracted code or links from wait_for_code or list_emails instead.");
  });

  it("explains when the stored object is gone", async () => {
    const { owner, token, inbox } = await setup();
    await mail(inbox.address, "Gone");
    const id = await firstId(token, inbox);
    await env.MAIL.delete(`${inbox.inbox_id}/${id}.eml`);
    const r = await raw(owner, id);
    expect(r.status).toBe(410);
    expect(r.json.error).toBe("body_discarded");
    expect(r.json.next_step).toBe("Use the extracted code or links from wait_for_code or list_emails instead.");
  });
});
