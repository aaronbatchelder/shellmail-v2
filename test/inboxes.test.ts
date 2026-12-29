// test/inboxes.test.ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/lib/crypto";
import { purgeInbox } from "../src/purge";
import { runRetention } from "../src/retention";
import { call, deliver, pass, signup, inboxBody } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const create = async (token: string, body?: unknown) => (await call("POST", "/v2/inboxes", { token, body: inboxBody(body) })).json;
const mail = (to: string) => ({ from: "a@acme.com", to, subject: "Your code", text: "Your code is 482913", auth: pass("acme.com") });
const count = async (table: "messages" | "extractions" | "inboxes") =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const stored = async (prefix: string) => (await env.MAIL.list({ prefix })).objects.map((o) => o.key);
const tokenId = async (token: string) =>
  (await env.DB.prepare("SELECT id FROM tokens WHERE token_hash = ?").bind(await sha256Hex(token)).first<{ id: string }>())!.id;

// Makes the next address draws return the given letters (index into the base32 alphabet); ids are unaffected.
function forceAddresses(...draws: number[]) {
  const real = crypto.getRandomValues.bind(crypto);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: Uint8Array) => {
    const next = array.length === 10 ? draws.shift() : undefined;
    return next === undefined ? real(array) : array.fill(next);
  }) as typeof crypto.getRandomValues);
}

describe("create_inbox", () => {
  it("creates a disposable inbox with only any_sender", async () => {
    const { agent_token } = await signup();
    const r = await call("POST", "/v2/inboxes", { token: agent_token, body: { any_sender: true } });
    expect(r.status).toBe(201);
    expect(r.json.address).toMatch(/^[a-z2-7]{10}@shellmail\.test$/);
    expect(r.json.inbox_id).toMatch(/^ibx_[a-z2-7]{16}$/);
    expect(r.json.for_domain).toBeNull();
    const hours = (Date.parse(r.json.expires_at) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThan(24.1);
  });

  it("accepts a site, a ttl and keep", async () => {
    const { agent_token } = await signup();
    expect((await create(agent_token, { for: "https://www.acme-cloud.io/signup", ttl: "2h" })).for_domain).toBe("acme-cloud.io");
    expect((await create(agent_token, { for: "my-app.vercel.app" })).for_domain).toBe("my-app.vercel.app");
    expect((await create(agent_token, { keep: true })).expires_at).toBeNull();
  });

  it("enforces owner limits", async () => {
    const { owner_key, agent_token } = await signup();
    expect((await create(agent_token, { ttl: "90d" })).error).toBe("ttl_too_long");
    for (const ttl of ["soon", 5, true]) expect((await create(agent_token, { ttl })).error, String(ttl)).toBe("invalid_ttl");
    await call("PUT", "/v2/settings", { token: owner_key, body: { allow_keep: false } });
    expect((await create(agent_token, { keep: true })).error).toBe("keep_not_allowed");
  });

  it("refuses a `keep` that is not a boolean", async () => {
    const { agent_token } = await signup();
    for (const keep of ["true", 1, 0, "", {}]) {
      const r = await call("POST", "/v2/inboxes", { token: agent_token, body: { keep, any_sender: true } });
      expect([r.status, r.json.error], JSON.stringify(keep)).toEqual([400, "invalid_keep"]);
    }
    expect(await count("inboxes")).toBe(0);
    expect((await create(agent_token, { keep: null })).expires_at).not.toBeNull();
    expect((await create(agent_token, { keep: false })).expires_at).not.toBeNull();
  });

  it("validates a ttl sent with keep, then ignores it", async () => {
    const { agent_token } = await signup();
    for (const ttl of ["soon", 5]) expect((await create(agent_token, { keep: true, ttl })).error, String(ttl)).toBe("invalid_ttl");
    // One site each: two inboxes per site is the cap.
    for (const ttl of ["2h", "90d", null]) expect((await create(agent_token, { keep: true, ttl, for: `keep-${ttl}.com` })).expires_at, String(ttl)).toBeNull();
  });

  it("refuses a `for` that does not name one site", async () => {
    const { agent_token } = await signup();
    const bad = [
      "not a site", "", 42, "https://user:pw@acme.com", "user@acme.com", "1.2.3.4", "http://127.0.0.1/x", "http://0x7f000001",
      "http://[::1]/", "com", "co.uk", "vercel.app", "https://vercel.app/signup", "github.io.",
    ];
    for (const site of bad) {
      const r = await call("POST", "/v2/inboxes", { token: agent_token, body: { for: site } });
      expect([r.status, r.json.error], String(site)).toEqual([400, "invalid_domain"]);
    }
    expect(await count("inboxes")).toBe(0);
  });

  it("records the new inbox id in the audit log", async () => {
    const { owner_key, agent_token } = await signup();
    const inbox = await create(agent_token);
    const entries = (await call("GET", "/v2/audit", { token: owner_key })).json.entries;
    expect(entries.find((e: any) => e.action === "POST /v2/inboxes").target).toBe(inbox.inbox_id);
  });

  it("draws a new address when one is taken", async () => {
    const { agent_token } = await signup();
    forceAddresses(0, 0, 0, 0, 1);
    expect((await create(agent_token)).address).toBe("aaaaaaaaaa@shellmail.test");
    const second = await call("POST", "/v2/inboxes", { token: agent_token, body: { any_sender: true } });
    expect(second.status).toBe(201);
    expect(second.json.address).toBe("bbbbbbbbbb@shellmail.test");
  });

  it("gives up after three retries", async () => {
    const { agent_token } = await signup();
    forceAddresses(0, 0, 0, 0, 0, 1);
    await create(agent_token);
    const r = await call("POST", "/v2/inboxes", { token: agent_token, body: { any_sender: true } });
    expect([r.status, r.json.error]).toEqual([503, "address_unavailable"]);
    expect(await count("inboxes")).toBe(1);
  });

  it("never lets LIVE_INBOX_CAP go past 500 live inboxes per owner", async () => {
    const { agent_token } = await signup();
    const o = { env: { LIVE_INBOX_CAP: "100000" } };
    const first = (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "first.com" }, ...o })).json;
    await env.DB
      .prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 499) " +
          "INSERT INTO inboxes (id, owner_id, address, site_key, created_at) SELECT 'ibx_seed' || i, owner_id, 'seed' || i || '@shellmail.test', 'seed' || i || '.com', created_at FROM inboxes, n WHERE id = ?",
      )
      .bind(first.inbox_id)
      .run();
    const r = await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" }, ...o });
    expect([r.status, r.json.error]).toEqual([429, "inbox_cap_reached"]);
    expect(r.json.message).toMatch(/500 live inboxes, and 500 is the most/);
    await call("DELETE", `/v2/inboxes/${first.inbox_id}`, { token: agent_token });
    expect((await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" }, ...o })).status).toBe(201);
  });
});

describe("list and delete", () => {
  it("only shows the token's own inboxes, and never confirms another's", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    const second = (await call("POST", "/v2/tokens", { token: a.owner_key, body: {} })).json.token;
    const mine = await create(a.agent_token);
    await create(b.agent_token);
    const list = await call("GET", "/v2/inboxes", { token: a.agent_token });
    expect(list.json.inboxes.map((i: any) => i.inbox_id)).toEqual([mine.inbox_id]);
    for (const token of [b.agent_token, second]) {
      const other = await call("DELETE", `/v2/inboxes/${mine.inbox_id}`, { token });
      expect([other.status, other.json.error]).toEqual([404, "not_found"]);
    }
    expect((await call("GET", "/v2/inboxes", { token: second })).json.inboxes).toEqual([]);
  });

  it("includes inboxes assigned to the token, but not across owners", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    const second = (await call("POST", "/v2/tokens", { token: a.owner_key, body: {} })).json.token;
    const mine = await create(a.agent_token);
    const assign = async (token: string) =>
      env.DB.prepare("UPDATE inboxes SET assigned_token = ? WHERE id = ?").bind(await tokenId(token), mine.inbox_id).run();

    await assign(b.agent_token);
    expect((await call("GET", "/v2/inboxes", { token: b.agent_token })).json.inboxes).toEqual([]);
    expect((await call("DELETE", `/v2/inboxes/${mine.inbox_id}`, { token: b.agent_token })).status).toBe(404);

    await assign(second);
    expect((await call("GET", "/v2/inboxes", { token: second })).json.inboxes).toHaveLength(1);
    expect((await call("DELETE", `/v2/inboxes/${mine.inbox_id}`, { token: second })).status).toBe(200);
  });

  it("lists every active inbox up to the owner cap", async () => {
    const { agent_token } = await signup();
    const first = await create(agent_token);
    await env.DB
      .prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 499) " +
          "INSERT INTO inboxes (id, owner_id, created_by_token, address, created_at) " +
          "SELECT 'ibx_seed' || i, owner_id, created_by_token, 'seed' || i || '@shellmail.test', created_at FROM inboxes, n WHERE id = ?",
      )
      .bind(first.inbox_id)
      .run();
    expect((await call("GET", "/v2/inboxes", { token: agent_token })).json.inboxes).toHaveLength(500);
  });

  it("indexes inboxes by owner", async () => {
    const plan = await env.DB
      .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM inboxes WHERE owner_id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
      .bind("own_x", "2026-01-01")
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" ")).toContain("idx_inboxes_owner");
  });

  it("answers 404 for a badly formed id", async () => {
    const { agent_token } = await signup();
    await env.DB
      .prepare("INSERT INTO inboxes (id, owner_id, created_by_token, address, created_at) SELECT 'ibx_BAD', owner_id, id, 'x@shellmail.test', created_at FROM tokens")
      .run();
    // The row exists and belongs to this token: only the format check can refuse it.
    const r = await call("DELETE", "/v2/inboxes/ibx_BAD", { token: agent_token });
    expect([r.status, r.json.error]).toEqual([404, "not_found"]);
  });

  it("deletes the inbox and its mail, and rejects mail afterwards", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    await deliver(mail(inbox.address));
    expect(await stored(`${inbox.inbox_id}/`)).toHaveLength(1);
    const del = await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token });
    expect(del.status).toBe(200);
    expect(await stored(`${inbox.inbox_id}/`)).toEqual([]);
    expect(await count("messages")).toBe(0);
    expect(await count("extractions")).toBe(0);
    expect((await call("GET", "/v2/inboxes", { token: agent_token })).json.inboxes).toEqual([]);
    expect((await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token })).status).toBe(404);

    expect((await deliver(mail(inbox.address))).rejected).not.toBeNull();
    expect(await count("messages")).toBe(0);
    expect(await stored(`${inbox.inbox_id}/`)).toEqual([]);
  });

  it("hides expired inboxes from the list but still lets the token delete them", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    await env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await call("GET", "/v2/inboxes", { token: agent_token })).json.inboxes).toEqual([]);
    expect((await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token })).status).toBe(200);
  });

  it("leaves nothing behind when the inbox is deleted while mail is arriving", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    const put = env.MAIL.put.bind(env.MAIL);
    vi.spyOn(env.MAIL, "put").mockImplementationOnce(async (key, value) => {
      await purgeInbox(env, inbox.inbox_id);
      return (await put(key, value))!;
    });
    await deliver(mail(inbox.address));
    expect(await count("messages")).toBe(0);
    expect(await count("extractions")).toBe(0);
    expect(await stored(`${inbox.inbox_id}/`)).toEqual([]);
  });
});

describe("a failing late-purge check never fails delivery", () => {
  const queued = async () => (await env.DB.prepare("SELECT inbox_id FROM purge_queue").all<{ inbox_id: string }>()).results.map((r) => r.inbox_id);
  const events = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter((c) => c[0] === "email_late_purge_failed");

  it("keeps the committed message and its .eml when the recheck fails on a live inbox", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      if (sql.startsWith("SELECT 1 FROM inboxes")) throw new Error("d1 down");
      return prepare(sql);
    });
    expect((await deliver(mail(inbox.address))).rejected).toBeNull();
    vi.mocked(env.DB.prepare).mockRestore();

    expect(await count("messages")).toBe(1);
    expect(await stored(`${inbox.inbox_id}/`)).toHaveLength(1);
    expect(events(log)).toHaveLength(1);
    const detail = JSON.parse(events(log)[0]![1] as string);
    expect(Object.keys(detail).sort()).toEqual(["error", "inbox_id", "message_id"]);
    expect(detail).toMatchObject({ inbox_id: inbox.inbox_id, error: "Error" });
  });

  it("queues a failed late purge, and the next retention run removes the row and the object", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const put = env.MAIL.put.bind(env.MAIL);
    vi.spyOn(env.MAIL, "put").mockImplementationOnce(async (key, value) => {
      await purgeInbox(env, inbox.inbox_id);
      vi.spyOn(env.MAIL, "list").mockRejectedValueOnce(new Error("r2 down"));
      return (await put(key, value))!;
    });
    expect((await deliver(mail(inbox.address))).rejected).toBeNull();
    vi.mocked(env.MAIL.list).mockRestore();

    expect(await count("messages")).toBe(1);
    expect(await stored(`${inbox.inbox_id}/`)).toHaveLength(1);
    expect(events(log)).toHaveLength(1);
    expect(await queued()).toEqual([inbox.inbox_id]);

    expect(await runRetention(env)).toMatchObject({ inboxes_purged: 1, inboxes_failed: 0 });
    expect(await count("messages")).toBe(0);
    expect(await count("extractions")).toBe(0);
    expect(await stored(`${inbox.inbox_id}/`)).toEqual([]);
    expect(await queued()).toEqual([]);
  });

  // A handler can be killed between storing and rechecking, so the message itself must leave the retry behind.
  it("queues a message stored for a deleted inbox in the same write", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    const put = env.MAIL.put.bind(env.MAIL);
    vi.spyOn(env.MAIL, "put").mockImplementationOnce(async (key, value) => {
      await purgeInbox(env, inbox.inbox_id);
      return (await put(key, value))!;
    });
    await deliver(mail(inbox.address));
    expect(await queued()).toEqual([inbox.inbox_id]);
    await runRetention(env);
    expect(await queued()).toEqual([]);
  });

  it("queues nothing for a live inbox, and retention only unqueues one whose recheck failed", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    await deliver(mail(inbox.address));
    expect(await queued()).toEqual([]);

    vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql) => {
      if (sql.startsWith("SELECT 1 FROM inboxes")) throw new Error("d1 down");
      return prepare(sql);
    });
    await deliver(mail(inbox.address));
    vi.mocked(env.DB.prepare).mockRestore();
    expect(await queued()).toEqual([inbox.inbox_id]);

    expect(await runRetention(env)).toMatchObject({ inboxes_purged: 0 });
    expect(await queued()).toEqual([]);
    expect(await count("messages")).toBe(2);
    expect(await stored(`${inbox.inbox_id}/`)).toHaveLength(2);
  });

  it("queues a DELETE that fails partway, and still answers 404 once the inbox is gone", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    await deliver(mail(inbox.address));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.MAIL, "list").mockRejectedValueOnce(new Error("r2 down"));
    expect((await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token })).status).toBe(500);
    vi.mocked(env.MAIL.list).mockRestore();
    expect(await queued()).toEqual([inbox.inbox_id]);

    await runRetention(env);
    expect(await queued()).toEqual([]);
    expect(await count("messages")).toBe(0);
    expect((await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token })).status).toBe(404);
  });
});

describe("purgeInbox", () => {
  it("removes orphaned objects across pages, leaves other inboxes alone, and can run twice", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    const other = await create(agent_token);
    await deliver(mail(inbox.address));
    await deliver(mail(other.address));
    for (let i = 0; i < 4; i++) await env.MAIL.put(`${inbox.inbox_id}/orphan${i}.eml`, "x");

    const list = env.MAIL.list.bind(env.MAIL);
    const spy = vi.spyOn(env.MAIL, "list").mockImplementation((o) => list({ ...o, limit: 2 }));
    await purgeInbox(env, inbox.inbox_id);
    expect(spy.mock.calls.length).toBeGreaterThan(1);
    spy.mockRestore();
    await purgeInbox(env, inbox.inbox_id);

    expect(await stored(`${inbox.inbox_id}/`)).toEqual([]);
    expect(await stored(`${other.inbox_id}/`)).toHaveLength(1);
    expect(await count("messages")).toBe(1);
  });

  it("stops new mail at once and can be retried when storage fails", async () => {
    const { agent_token } = await signup();
    const inbox = await create(agent_token);
    await deliver(mail(inbox.address));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.MAIL, "delete").mockRejectedValueOnce(new Error("r2 down"));
    expect((await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token })).status).toBe(500);
    expect((await deliver(mail(inbox.address))).rejected).not.toBeNull();
    expect((await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token })).status).toBe(200);
    expect(await count("messages")).toBe(0);
    expect(await stored(`${inbox.inbox_id}/`)).toEqual([]);
  });
});
