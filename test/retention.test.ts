import { applyD1Migrations, createExecutionContext, createScheduledController, reset, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { queuePurge } from "../src/purge";
import { runRetention } from "../src/retention";
import { call, deliver, pass, signup, inboxBody } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...args).first<{ n: number }>())!.n;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const createInbox = async (token: string, body?: unknown) => (await call("POST", "/v2/inboxes", { token, body: inboxBody(body) })).json;
const mail = (to: string) => deliver({ from: "a@acme.com", to, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") });
const keyOf = async (inboxId: string) =>
  (await env.DB.prepare("SELECT r2_key FROM messages WHERE inbox_id = ?").bind(inboxId).first<{ r2_key: string }>())!.r2_key;
const expire = (inboxId: string) =>
  env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(inboxId).run();
const addOwner = (id: string, settings: object | null = null) =>
  env.DB
    .prepare("INSERT INTO owners (id, email, owner_key_hash, settings_json, created_at) VALUES (?1, ?1, ?1, ?2, '2000-01-01')")
    .bind(id, settings && JSON.stringify(settings));
const addAudit = (ownerId: string, action: string, ts: string) =>
  env.DB.prepare("INSERT INTO audit_log (ts, owner_id, action, result) VALUES (?, ?, ?, 'ok')").bind(ts, ownerId, action);

it("purges expired inboxes, old codes, rate events and old audit entries", async () => {
  const { agent_token } = await signup();
  const inbox = await createInbox(agent_token);
  const kept = await createInbox(agent_token, { keep: true });
  await mail(inbox.address);
  await mail(kept.address);
  const key = await keyOf(inbox.inbox_id);
  const keptKey = await keyOf(kept.inbox_id);

  await expire(inbox.inbox_id);
  await env.DB.prepare("INSERT INTO owner_codes (email, purpose, code_hash, expires_at) VALUES ('old@example.com', 'signup', 'h', '2000-01-01')").run();
  await env.DB.prepare("INSERT INTO owner_codes (email, purpose, code_hash, expires_at) VALUES ('new@example.com', 'signup', 'h', '2999-01-01')").run();
  await env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('x', '2000-01-01')").run();
  await env.DB.prepare("INSERT INTO audit_log (ts, owner_id, action, result) SELECT '2000-01-01', id, 'old', 'ok' FROM owners WHERE id <> 'own_detached'").run();

  const summary = await runRetention(env);

  // The inbox expired in 2000, long past the 90 days its owner stays linked to it (test/owner-link-expiry.test.ts).
  expect(summary).toEqual({ inboxes_purged: 1, inboxes_failed: 0, codes_deleted: 1, rate_events_deleted: 1, audit_deleted: 1, owner_links_cut: 1, unclaimed_purged: 0, sessions_deleted: 0 });
  expect((await env.DB.prepare("SELECT deleted_at FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<any>()).deleted_at).toBeTruthy();
  expect(await env.MAIL.head(key)).toBeNull();
  expect(await env.MAIL.head(keptKey)).not.toBeNull();
  expect(await count("messages WHERE inbox_id = ?", kept.inbox_id)).toBe(1);
  expect(await count("owner_codes WHERE email = 'old@example.com'")).toBe(0);
  expect(await count("owner_codes WHERE email = 'new@example.com'")).toBe(1);
  expect(await count("rate_events WHERE key = 'x'")).toBe(0);
  expect(await count("audit_log WHERE action = 'old'")).toBe(0);
  expect(await count("audit_log WHERE action = 'owner.signup'")).toBe(1);

  // Running again finds nothing left to do.
  expect(await runRetention(env)).toEqual({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 0, audit_deleted: 0, owner_links_cut: 0, unclaimed_purged: 0, sessions_deleted: 0 });
});

it("finishes purging a queued deleted inbox that still holds mail", async () => {
  const { agent_token } = await signup();
  const inbox = await createInbox(agent_token);
  await mail(inbox.address);
  await mail(inbox.address);
  const key = await keyOf(inbox.inbox_id);
  // What a failed late purge leaves behind.
  await env.DB.prepare("UPDATE inboxes SET deleted_at = '2000-01-01', expires_at = '2000-01-01' WHERE id = ?").bind(inbox.inbox_id).run();
  await env.DB.prepare("INSERT INTO purge_queue (inbox_id, queued_at) VALUES (?, '2000-01-01')").bind(inbox.inbox_id).run();
  expect(await env.MAIL.head(key)).not.toBeNull();

  expect((await runRetention(env)).inboxes_purged).toBe(1);

  expect(await env.MAIL.head(key)).toBeNull();
  expect(await count("messages WHERE inbox_id = ?", inbox.inbox_id)).toBe(0);
  expect(await count("extractions")).toBe(0);
});

it("queues the leftovers of deleted inboxes when the queue is created", async () => {
  await reset();
  const before = env.TEST_MIGRATIONS.filter((m) => m.name < "0008");
  await applyD1Migrations(env.DB, before);
  await addOwner("o").run();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, created_at, deleted_at) VALUES ('gone', 'o', 'g', '2000-01-01', '2000-01-01')"),
    env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, created_at, deleted_at) VALUES ('clean', 'o', 'c', '2000-01-01', '2000-01-01')"),
    env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, created_at) VALUES ('live', 'o', 'l', '2000-01-01')"),
    ...["gone", "gone", "live"].map((id, i) => env.DB.prepare("INSERT INTO messages (id, inbox_id, received_at) VALUES (?, ?, '2000-01-01')").bind(`em_${i}`, id)),
  ]);
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const { results } = await env.DB.prepare("SELECT inbox_id FROM purge_queue").all();
  expect(results).toEqual([{ inbox_id: "gone" }]);
});

it("never purges a live inbox queued while the run is under way", async () => {
  const { agent_token } = await signup();
  const inbox = await createInbox(agent_token, { keep: true });
  await mail(inbox.address);
  const key = await keyOf(inbox.inbox_id);
  // Queued just after the run has unqueued the live inboxes, as a failed late-purge check could.
  const db = {
    prepare: (sql: string) => {
      const statement = env.DB.prepare(sql);
      if (!sql.startsWith("DELETE FROM purge_queue WHERE EXISTS")) return statement;
      return {
        bind: (...args: unknown[]) => ({
          run: async () => {
            const result = await statement.bind(...args).run();
            await queuePurge(env, inbox.inbox_id);
            return result;
          },
        }),
      };
    },
    batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
  } as unknown as D1Database;

  expect(await runRetention({ ...env, DB: db })).toMatchObject({ inboxes_purged: 0, inboxes_failed: 0 });

  expect(await count("purge_queue")).toBe(1);
  expect(await count("messages WHERE inbox_id = ?", inbox.inbox_id)).toBe(1);
  expect(await env.MAIL.head(key)).not.toBeNull();
  expect(await count("inboxes WHERE id = ? AND deleted_at IS NULL AND expires_at IS NULL", inbox.inbox_id)).toBe(1);
  // The next run unqueues it.
  await runRetention(env);
  expect(await count("purge_queue")).toBe(0);
});

it("keeps rate events long enough for the daily cap", async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('recent', ?)").bind(ago(23 * HOUR)),
    env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('stale', ?)").bind(ago(26 * HOUR)),
  ]);
  expect((await runRetention(env)).rate_events_deleted).toBe(1);
  expect(await count("rate_events WHERE key = 'recent'")).toBe(1);
});

it("applies each owner's audit retention, 90 days by default", async () => {
  await env.DB.batch([
    addOwner("short", { audit_retention_days: 1 }),
    addOwner("long", { audit_retention_days: 365 }),
    addOwner("unset"),
    addAudit("short", "gone", ago(2 * DAY)),
    addAudit("short", "stays", ago(HOUR)),
    addAudit("long", "stays", ago(100 * DAY)),
    addAudit("long", "gone", ago(366 * DAY)),
    addAudit("unset", "stays", ago(89 * DAY)),
    addAudit("unset", "gone", ago(91 * DAY)),
  ]);

  expect((await runRetention(env)).audit_deleted).toBe(3);
  expect(await count("audit_log WHERE action = 'gone'")).toBe(0);
  expect(await count("audit_log WHERE action = 'stays'")).toBe(3);
});

it("reaches owners beyond the first page", async () => {
  const stmts = [];
  for (let i = 0; i < 450; i++) {
    const id = `ow_${String(i).padStart(3, "0")}`;
    stmts.push(addOwner(id), addAudit(id, "gone", "2000-01-01"));
  }
  await env.DB.batch(stmts);
  expect((await runRetention(env)).audit_deleted).toBe(450);
});

it("carries on when one inbox fails, logging only its id and the error name", async () => {
  const { agent_token } = await signup();
  const bad = await createInbox(agent_token);
  const good = await createInbox(agent_token);
  await mail(bad.address);
  await mail(good.address);
  await expire(bad.inbox_id);
  await expire(good.inbox_id);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const mailStore = {
    list: (o: R2ListOptions) => {
      if (o.prefix === `${bad.inbox_id}/`) throw new TypeError("secret detail");
      return env.MAIL.list(o);
    },
    delete: (keys: string[]) => env.MAIL.delete(keys),
  } as unknown as R2Bucket;

  expect((await runRetention({ ...env, MAIL: mailStore })).inboxes_purged).toBe(1);

  expect(await count("messages WHERE inbox_id = ?", good.inbox_id)).toBe(0);
  expect(await count("messages WHERE inbox_id = ?", bad.inbox_id)).toBe(1);
  expect(logged.mock.calls).toEqual([["retention_purge_failed", JSON.stringify({ inbox_id: bad.inbox_id, error: "TypeError" })]]);
  // The next run retries it.
  expect((await runRetention(env)).inboxes_purged).toBe(1);
});

// Expired inboxes with no mail, written directly: the API would rate limit this many.
const addExpiredInboxes = async (n: number) => {
  await addOwner("bulk").run();
  await env.DB.batch(
    Array.from({ length: n }, (_, i) =>
      env.DB
        .prepare("INSERT INTO inboxes (id, owner_id, address, expires_at, created_at) VALUES (?1, 'bulk', ?1, '2000-01-01', '2000-01-01')")
        .bind(`in_${i}`),
    ),
  );
};

it("leaves a live inbox and its mail alone", async () => {
  const { agent_token } = await signup();
  const inbox = await createInbox(agent_token);
  await mail(inbox.address);
  const key = await keyOf(inbox.inbox_id);

  expect((await runRetention(env)).inboxes_purged).toBe(0);

  const row = await env.DB.prepare("SELECT deleted_at, expires_at FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<any>();
  expect(row.deleted_at).toBeNull();
  expect(row.expires_at > new Date().toISOString()).toBe(true);
  expect(await count("messages WHERE inbox_id = ?", inbox.inbox_id)).toBe(1);
  expect(await env.MAIL.head(key)).not.toBeNull();
});

// An R2 binding whose list fails on the calls `fails` picks. A purge of an empty inbox lists once.
const flakyMail = (fails: (call: number) => boolean) => {
  let calls = 0;
  const list = vi.fn(async (o: R2ListOptions) => {
    if (fails(++calls)) throw new TypeError("down");
    return env.MAIL.list(o);
  });
  return { list, delete: (keys: string[]) => env.MAIL.delete(keys) };
};

it("stops purging after 5 failures in a row", async () => {
  await addExpiredInboxes(8);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const store = flakyMail(() => true);
  const summary = await runRetention({ ...env, MAIL: store as unknown as R2Bucket });
  expect(summary).toMatchObject({ inboxes_purged: 0, inboxes_failed: 5 });
  expect(store.list).toHaveBeenCalledTimes(5);
});

it("starts the failure count again after a success", async () => {
  await addExpiredInboxes(10);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const store = flakyMail((n) => n % 5 !== 0);
  const summary = await runRetention({ ...env, MAIL: store as unknown as R2Bucket });
  expect(summary).toMatchObject({ inboxes_purged: 2, inboxes_failed: 8 });
});

it("leaves the rest for the next run when the inbox limit or time budget is reached", async () => {
  await addExpiredInboxes(3);
  expect((await runRetention(env, { budgetMs: 0 })).inboxes_purged).toBe(0);
  const limited = { ...env, RETENTION_MAX_INBOXES: "2" };
  expect((await runRetention(limited)).inboxes_purged).toBe(2);
  expect((await runRetention(limited)).inboxes_purged).toBe(1);
});

it.each(["", "0", "-1", "2.5", "lots"])("ignores RETENTION_MAX_INBOXES=%j", async (value) => {
  await addExpiredInboxes(3);
  expect((await runRetention({ ...env, RETENTION_MAX_INBOXES: value })).inboxes_purged).toBe(3);
});

it("never purges more than 200 inboxes in a run", async () => {
  await addExpiredInboxes(201);
  expect((await runRetention({ ...env, RETENTION_MAX_INBOXES: "9999" })).inboxes_purged).toBe(200);
});

it("has an index for finding due inboxes", async () => {
  expect(await count("sqlite_master WHERE type = 'index' AND name = 'idx_inboxes_due'")).toBe(1);
});

it("deletes more audit rows than fit in one batch", async () => {
  await env.DB.batch([
    addOwner("busy"),
    env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12001) " +
        "INSERT INTO audit_log (ts, owner_id, action, result) SELECT '2000-01-01', 'busy', 'gone', 'ok' FROM n",
    ),
  ]);
  expect((await runRetention(env)).audit_deleted).toBe(12001);
});

it("skips an owner with unreadable settings and prunes the others", async () => {
  await env.DB.batch([
    addOwner("ok"),
    addOwner("garbled"),
    addOwner("wrong", { audit_retention_days: "soon" }),
    addOwner("negative", { audit_retention_days: -5 }),
    env.DB.prepare("UPDATE owners SET settings_json = '{secret' WHERE id = 'garbled'"),
    ...["ok", "garbled", "wrong", "negative"].map((id) => addAudit(id, "old", "2000-01-01")),
  ]);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});

  expect((await runRetention(env)).audit_deleted).toBe(1);

  expect(await count("audit_log WHERE owner_id = 'ok'")).toBe(0);
  expect(logged.mock.calls.sort()).toEqual(
    ["garbled", "negative", "wrong"].map((id) => ["retention_bad_settings", JSON.stringify({ owner_id: id })]),
  );
});

it("limits the queries spent on audit, and still reaches every owner over several runs", async () => {
  const stmts = [];
  for (let i = 0; i < 450; i++) {
    const id = `ow_${String(i).padStart(3, "0")}`;
    stmts.push(addOwner(id), addAudit(id, "gone", "2000-01-01"));
  }
  await env.DB.batch(stmts);
  // Five queries: the starting point, then two pages of owners and their deletes.
  // That is the fewest that lets a run wrap around to the first owners.
  expect((await runRetention(env, { auditQueries: 5 })).audit_deleted).toBeLessThanOrEqual(400);
  for (let run = 0; run < 60 && (await count("audit_log")) > 0; run++) await runRetention(env, { auditQueries: 5 });
  expect(await count("audit_log")).toBe(0);
});

it("runs from the scheduled handler and logs counts only", async () => {
  await env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('x', '2000-01-01')").run();
  const logged = vi.spyOn(console, "log").mockImplementation(() => {});
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController(), env, ctx);
  await waitOnExecutionContext(ctx);

  expect(await count("rate_events")).toBe(0);
  expect(logged).toHaveBeenCalledWith("retention_run", JSON.stringify({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 1, audit_deleted: 0, owner_links_cut: 0, unclaimed_purged: 0, sessions_deleted: 0 }));
});
