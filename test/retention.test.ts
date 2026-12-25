import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runRetention } from "../src/retention";
import { call, deliver, pass, signup } from "./helpers";

afterEach(() => vi.restoreAllMocks());

const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...args).first<{ n: number }>())!.n;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const createInbox = async (token: string, body?: unknown) => (await call("POST", "/v2/inboxes", { token, body })).json;
const mail = (to: string) => deliver({ from: "a@acme.com", to, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") });
const keyOf = async (inboxId: string) =>
  (await env.DB.prepare("SELECT r2_key FROM messages WHERE inbox_id = ?").bind(inboxId).first<{ r2_key: string }>())!.r2_key;
const expire = (inboxId: string) =>
  env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(inboxId).run();
const addOwner = (id: string, settings: object | null = null) =>
  env.DB
    .prepare("INSERT INTO owners (id, email, owner_key_hash, settings_json, created_at) VALUES (?1, ?1, ?1, ?2, '2000-01-01')")
    .bind(id, settings && JSON.stringify(settings));
const addAudit = (ownerId: string | null, action: string, ts: string) =>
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
  await env.DB.prepare("INSERT INTO audit_log (ts, owner_id, action, result) SELECT '2000-01-01', id, 'old', 'ok' FROM owners").run();

  const summary = await runRetention(env);

  expect(summary).toEqual({ inboxes_purged: 1, codes_deleted: 1, rate_events_deleted: 1, audit_deleted: 1 });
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
  expect(await runRetention(env)).toEqual({ inboxes_purged: 0, codes_deleted: 0, rate_events_deleted: 0, audit_deleted: 0 });
});

it("finishes purging a deleted inbox that still holds mail", async () => {
  const { agent_token } = await signup();
  const inbox = await createInbox(agent_token);
  await mail(inbox.address);
  const key = await keyOf(inbox.inbox_id);
  // What a failed late purge leaves behind.
  await env.DB.prepare("UPDATE inboxes SET deleted_at = '2000-01-01', expires_at = '2000-01-01' WHERE id = ?").bind(inbox.inbox_id).run();
  expect(await env.MAIL.head(key)).not.toBeNull();

  expect((await runRetention(env)).inboxes_purged).toBe(1);

  expect(await env.MAIL.head(key)).toBeNull();
  expect(await count("messages WHERE inbox_id = ?", inbox.inbox_id)).toBe(0);
  expect(await count("extractions")).toBe(0);
});

it("keeps rate events long enough for the daily cap", async () => {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('recent', ?)").bind(ago(23 * HOUR)),
    env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('stale', ?)").bind(ago(26 * HOUR)),
  ]);
  expect((await runRetention(env)).rate_events_deleted).toBe(1);
  expect(await count("rate_events WHERE key = 'recent'")).toBe(1);
});

it("applies each owner's audit retention, and 90 days to rows with no owner", async () => {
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
    addAudit(null, "stays", ago(89 * DAY)),
    addAudit(null, "gone", ago(91 * DAY)),
  ]);

  expect((await runRetention(env)).audit_deleted).toBe(4);
  expect(await count("audit_log WHERE action = 'gone'")).toBe(0);
  expect(await count("audit_log WHERE action = 'stays'")).toBe(4);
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

it("leaves the rest for the next run when the inbox limit or time budget is reached", async () => {
  const { agent_token } = await signup();
  for (let i = 0; i < 3; i++) await expire((await createInbox(agent_token)).inbox_id);

  expect((await runRetention(env, { budgetMs: 0 })).inboxes_purged).toBe(0);
  expect((await runRetention(env, { maxInboxes: 2 })).inboxes_purged).toBe(2);
  expect((await runRetention(env, { maxInboxes: 2 })).inboxes_purged).toBe(1);
});

it("runs from the scheduled handler and logs counts only", async () => {
  await env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('x', '2000-01-01')").run();
  const logged = vi.spyOn(console, "log").mockImplementation(() => {});
  const ctx = createExecutionContext();
  await worker.scheduled(createScheduledController(), env, ctx);
  await waitOnExecutionContext(ctx);

  expect(await count("rate_events")).toBe(0);
  expect(logged).toHaveBeenCalledWith("retention_run", JSON.stringify({ inboxes_purged: 0, codes_deleted: 0, rate_events_deleted: 1, audit_deleted: 0 }));
});
