// test/site-signal.test.ts — per-site counts of inboxes that ended without any mail from their site, and the
// warning POST /v2/inboxes adds when a site's recent share of those is high (it may be refusing ShellMail addresses).
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { purgeInbox } from "../src/purge";
import { runRetention } from "../src/retention";
import { noMailThresholds } from "../src/site-signal";
import { call, deliver, pass, signup } from "./helpers";
import { start } from "./start-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const create = (token: string, body: unknown, overrides?: Partial<Cloudflare.Env>) => call("POST", "/v2/inboxes", { token, body, env: overrides });
const outcomes = () => env.DB.prepare("SELECT site, day, ended, no_mail FROM site_mail_outcomes ORDER BY site, day").all().then((r) => r.results);
const today = () => new Date().toISOString().slice(0, 10);
const expire = (id: string) => env.DB.prepare("UPDATE inboxes SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), id).run();
const seed = (site: string, day: string, ended: number, noMail: number) =>
  env.DB.prepare("INSERT INTO site_mail_outcomes (site, day, ended, no_mail) VALUES (?, ?, ?, ?)").bind(site, day, ended, noMail).run();
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe("counting inboxes that end", () => {
  it("counts an inbox that expired with no mail as ended and no_mail, once, under its registrable domain", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "login.acme.com" })).json;
    await expire(inbox.inbox_id);
    await runRetention(env);
    expect(await outcomes()).toEqual([{ site: "acme.com", day: today(), ended: 1, no_mail: 1 }]);
    // Purging again (a retried delete, say) does not count it twice.
    await purgeInbox(env, inbox.inbox_id);
    await runRetention(env);
    expect(await outcomes()).toEqual([{ site: "acme.com", day: today(), ended: 1, no_mail: 1 }]);
  });

  it("counts an inbox that got mail from its site as ended only, verified or not", async () => {
    const { agent_token } = await signup();
    const a = (await create(agent_token, { for: "acme.com" })).json;
  it("never counts an inbox purged before migration 0018 (deleted, uncounted) when it is purged again", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Your code", text: "Your code is 482913", auth: pass("acme.com") });
    await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token });
    // As a row purged before 0018 reads: deleted, its mail gone, never counted.
    await env.DB.prepare("DELETE FROM site_mail_outcomes").run();
    await env.DB.prepare("UPDATE inboxes SET site_outcome_at = NULL").run();
    await purgeInbox(env, inbox.inbox_id);
    expect(await outcomes()).toEqual([]);
  });

    const b = (await create(agent_token, { for: "acme.com" })).json;
    await deliver({ from: "no-reply@mail.acme.com", to: a.address, subject: "Your code", text: "Your code is 482913", auth: pass("mail.acme.com") });
    await deliver({ from: "no-reply@acme.com", to: b.address, subject: "Welcome", text: "Hi", auth: "mx.test; dkim=fail" });
    await call("DELETE", `/v2/inboxes/${a.inbox_id}`, { token: agent_token });
    await call("DELETE", `/v2/inboxes/${b.inbox_id}`, { token: agent_token });
    expect(await outcomes()).toEqual([{ site: "acme.com", day: today(), ended: 2, no_mail: 0 }]);
  });

  it("counts mail only from another site as no mail from this one", async () => {
    const { agent_token } = await signup();
    const a = (await create(agent_token, { for: "acme.com" })).json;
    await deliver({ from: "news@other.com", to: a.address, subject: "Hello", text: "Hi", auth: pass("other.com") });
    await call("DELETE", `/v2/inboxes/${a.inbox_id}`, { token: agent_token });
    expect(await outcomes()).toEqual([{ site: "acme.com", day: today(), ended: 1, no_mail: 1 }]);
  });

  it("leaves out any_sender inboxes, demo inboxes, the canary's and blocked owners'", async () => {
    const { agent_token } = await signup();
    const any = (await create(agent_token, { any_sender: true })).json;
    await call("DELETE", `/v2/inboxes/${any.inbox_id}`, { token: agent_token });

    const s = await start();
    const demo = await env.DB.prepare("SELECT id FROM inboxes WHERE address LIKE '%@shellmail-try.test'").first<string>("id");
    expect(s.status).toBe(201);
    expect(demo).toBeTruthy();
    await purgeInbox(env, demo!);

    const canary = await signup("canary@example.com");
    const canaryOwner = await env.DB.prepare("SELECT id FROM owners WHERE email = 'canary@example.com'").first<string>("id");
    const c = (await create(canary.agent_token, { for: "acme.com" })).json;
    await call("DELETE", `/v2/inboxes/${c.inbox_id}`, { token: canary.agent_token, env: { CANARY_OWNER_ID: canaryOwner! } });

    const blocked = await signup("blocked@example.com");
    const x = (await create(blocked.agent_token, { for: "acme.com" })).json;
    await env.DB.prepare("UPDATE owners SET tier = 'blocked' WHERE email = 'blocked@example.com'").run();
    await purgeInbox(env, x.inbox_id);

    expect(await outcomes()).toEqual([]);
  });
});

describe("the warning on POST /v2/inboxes", () => {
  it("is absent for a site with too few ended inboxes, or a low no-mail share", async () => {
    const { agent_token } = await signup();
    await seed("acme.com", today(), 9, 9);
    await seed("beta.com", today(), 20, 15);
    expect((await create(agent_token, { for: "acme.com" })).json.warning).toBeUndefined();
    expect((await create(agent_token, { for: "beta.com" })).json.warning).toBeUndefined();
  });

  it("appears from 10 ended inboxes and 80% without mail in the last 7 days, summed across days", async () => {
    const { agent_token } = await signup();
    await seed("acme.com", today(), 4, 4);
    await seed("acme.com", daysAgo(6), 6, 4);
    // Older than the window: not counted.
    await seed("acme.com", daysAgo(8), 100, 0);
    const r = await create(agent_token, { for: "www.acme.com" });
    expect(r.status).toBe(201);
    expect(typeof r.json.warning).toBe("string");
    expect(r.json.warning).toContain("acme.com");
    expect(r.json.warning).toMatch(/may be refusing ShellMail addresses/);
    expect(r.json.warning).toMatch(/own email/);
    // Still a normal success: the inbox exists.
    expect(r.json.inbox_id).toMatch(/^ibx_/);
  });

  it("follows SITE_NO_MAIL_MIN_INBOXES, SITE_NO_MAIL_PERCENT and SITE_NO_MAIL_WINDOW_DAYS", async () => {
    const { agent_token } = await signup();
    await seed("acme.com", daysAgo(10), 3, 2);
    const loose = { SITE_NO_MAIL_MIN_INBOXES: "3", SITE_NO_MAIL_PERCENT: "60", SITE_NO_MAIL_WINDOW_DAYS: "14" };
    expect((await create(agent_token, { for: "acme.com" }, loose)).json.warning).toBeDefined();
    expect((await create(agent_token, { for: "acme.com" }, { ...loose, SITE_NO_MAIL_PERCENT: "70" })).json.warning).toBeUndefined();
  });

  it("reads bad threshold values as the defaults, and holds them to their ranges", () => {
    expect(noMailThresholds({} as never)).toEqual({ minInboxes: 10, percent: 80, windowDays: 7 });
    expect(noMailThresholds({ SITE_NO_MAIL_MIN_INBOXES: "x", SITE_NO_MAIL_PERCENT: "0", SITE_NO_MAIL_WINDOW_DAYS: "-1" } as never)).toEqual({
      minInboxes: 10,
      percent: 80,
      windowDays: 7,
    });
    expect(noMailThresholds({ SITE_NO_MAIL_PERCENT: "250", SITE_NO_MAIL_WINDOW_DAYS: "400" } as never)).toMatchObject({ percent: 100, windowDays: 30 });
  });

  it("is never added to an any_sender inbox", async () => {
    const { agent_token } = await signup();
    const r = await create(agent_token, { any_sender: true });
    expect(r.json.warning).toBeUndefined();
  });
});

describe("retention", () => {
  it("deletes per-site counts older than 31 days", async () => {
    await seed("acme.com", daysAgo(32), 5, 5);
    await seed("acme.com", daysAgo(30), 5, 5);
    await runRetention(env);
    expect((await outcomes()).map((r: any) => r.day)).toEqual([daysAgo(30)]);
  });
});
