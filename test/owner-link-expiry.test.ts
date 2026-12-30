// test/owner-link-expiry.test.ts
// Which owner made an inbox is kept for OWNER_LINK_RETENTION_DAYS (default 90) after the inbox ends, then cut:
// the row stays (its address is never handed out again) but points at the detached owner, which nobody is.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DETACHED_OWNER, DETACH_AUDIT_SQL, runRetention } from "../src/retention";
import { sendHeldDigests } from "../src/held-digest";
import { buildReport } from "../src/telemetry";
import { call, deliver, pass, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
type Overrides = Partial<Cloudflare.Env>;
const retention = (overrides: Overrides = {}) => runRetention({ ...env, ...overrides } as typeof env);

const create = async (token: string, body: unknown = { for: "github.com" }) => {
  const r = await call("POST", "/v2/inboxes", { token, body });
  expect(r.status).toBe(201);
  return r.json as { inbox_id: string; address: string };
};

type Row = {
  owner_id: string;
  address: string;
  for_domain: string | null;
  site_key: string | null;
  created_by_token: string | null;
  assigned_token: string | null;
  any_sender: number;
  keep: number;
  created_at: string;
  expires_at: string | null;
  deleted_at: string | null;
};
const row = (id: string) => env.DB.prepare("SELECT * FROM inboxes WHERE id = ?").bind(id).first<Row>().then((r) => r!);

// An inbox that was deleted `days` ago (the purge sets expires_at, then deleted_at), created a day before that.
const endedAgo = (id: string, days: number, { deleted = true } = {}) =>
  env.DB
    .prepare("UPDATE inboxes SET created_at = ?2, expires_at = ?3, deleted_at = ?4 WHERE id = ?1")
    .bind(id, ago(days + 1), ago(days), deleted ? ago(days) : null)
    .run();

describe("cutting the link to the owner", () => {
  it("keeps the link at 89 days after a deleted inbox ended, and cuts it at 91", async () => {
    const { agent_token } = await signup();
    const young = await create(agent_token);
    const old = await create(agent_token, { for: "gitlab.com" });
    await endedAgo(young.inbox_id, 89);
    await endedAgo(old.inbox_id, 91);
    const before = await row(young.inbox_id);
    const oldBefore = await row(old.inbox_id);

    const summary = await runRetention(env);

    expect(summary.owner_links_cut).toBe(1);
    expect(await row(young.inbox_id)).toEqual(before);
    const cut = await row(old.inbox_id);
    expect(cut).toMatchObject({
      owner_id: DETACHED_OWNER,
      address: old.address,
      for_domain: null,
      site_key: null,
      created_by_token: null,
      assigned_token: null,
    });
    // Only the day it was created and ended stays.
    const day = (t: string | null) => t && `${t.slice(0, 10)}T00:00:00.000Z`;
    expect(cut).toMatchObject({ created_at: day(oldBefore.created_at), expires_at: day(oldBefore.expires_at), deleted_at: day(oldBefore.deleted_at) });
  });

  it("cuts an inbox that expired more than 90 days ago, whether or not its purge finished", async () => {
    const { agent_token } = await signup();
    const a = await create(agent_token);
    const b = await create(agent_token, { any_sender: true });
    await endedAgo(a.inbox_id, 91, { deleted: false });
    await endedAgo(b.inbox_id, 120);
    expect((await runRetention(env)).owner_links_cut).toBe(2);
    expect((await row(a.inbox_id)).owner_id).toBe(DETACHED_OWNER);
    expect((await row(b.inbox_id)).owner_id).toBe(DETACHED_OWNER);
    // Running again finds nothing left to cut.
    expect((await runRetention(env)).owner_links_cut).toBe(0);
  });

  it("never touches a live inbox, kept or not, however old", async () => {
    const { agent_token } = await signup();
    const kept = await create(agent_token, { for: "github.com", keep: true });
    const live = await create(agent_token, { for: "gitlab.com", ttl: "30d" });
    await env.DB.prepare("UPDATE inboxes SET created_at = ? WHERE id IN (?, ?)").bind(ago(800), kept.inbox_id, live.inbox_id).run();
    const before = [await row(kept.inbox_id), await row(live.inbox_id)];
    expect(before[0]!.expires_at).toBeNull();

    expect((await runRetention(env)).owner_links_cut).toBe(0);

    expect([await row(kept.inbox_id), await row(live.inbox_id)]).toEqual(before);
    // Still the owner's, and still working.
    const listed = (await call("GET", "/v2/inboxes", { token: agent_token })).json.inboxes.map((i: { inbox_id: string }) => i.inbox_id);
    expect(listed).toEqual(expect.arrayContaining([kept.inbox_id, live.inbox_id]));
  });

  it("counts a kept inbox's 90 days from when it ends (its token was revoked), not from when it was made", async () => {
    const { agent_token } = await signup();
    const kept = await create(agent_token, { for: "github.com", keep: true });
    await env.DB.prepare("UPDATE inboxes SET created_at = ?, expires_at = ? WHERE id = ?").bind(ago(800), ago(30), kept.inbox_id).run();
    expect((await runRetention(env)).owner_links_cut).toBe(0);
    await env.DB.prepare("UPDATE inboxes SET expires_at = ? WHERE id = ?").bind(ago(91), kept.inbox_id).run();
    expect((await runRetention(env)).owner_links_cut).toBe(1);
  });

  it("follows OWNER_LINK_RETENTION_DAYS, but never cuts sooner than the per-site window looks back", async () => {
    const { agent_token } = await signup();
    const a = await create(agent_token);
    const b = await create(agent_token, { for: "gitlab.com" });
    await endedAgo(a.inbox_id, 40);
    await endedAgo(b.inbox_id, 20);

    // 10 days asked for, but the site window is 30 days: an inbox it still counts keeps its owner and site.
    expect((await retention({ OWNER_LINK_RETENTION_DAYS: "10" })).owner_links_cut).toBe(1);
    expect((await row(a.inbox_id)).owner_id).toBe(DETACHED_OWNER);
    expect((await row(b.inbox_id)).owner_id).not.toBe(DETACHED_OWNER);
  });

  it("keeps the link while a longer per-site window still counts the inbox", async () => {
    const { agent_token } = await signup();
    const a = await create(agent_token);
    const b = await create(agent_token);
    await endedAgo(a.inbox_id, 100);
    await endedAgo(b.inbox_id, 100);
    const caps = { SITE_INBOX_WINDOW_DAYS: "365" };

    expect((await retention(caps)).owner_links_cut).toBe(0);
    // Both still count against the owner for github.com.
    const r = await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "github.com" }, env: caps });
    expect(r.status).toBe(429);
    expect(r.json.error).toBe("site_cap_reached");
  });

  it("falls back to 90 days on a value that is not a whole number of days", async () => {
    const { agent_token } = await signup();
    const a = await create(agent_token);
    await endedAgo(a.inbox_id, 91);
    for (const bad of ["0", "-5", "abc", "1.5", ""]) {
      await endedAgo(a.inbox_id, 89);
      expect((await retention({ OWNER_LINK_RETENTION_DAYS: bad })).owner_links_cut).toBe(0);
    }
    await endedAgo(a.inbox_id, 91);
    expect((await retention({ OWNER_LINK_RETENTION_DAYS: "x" })).owner_links_cut).toBe(1);
  });

  it("works in bounded batches and catches up over later runs", async () => {
    await signup();
    const ownerId = (await env.DB.prepare("SELECT owner_id FROM tokens WHERE revoked_at IS NULL LIMIT 1").first<string>("owner_id"))!;
    await env.DB
      .prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2100) " +
          "INSERT INTO inboxes (id, owner_id, address, for_domain, site_key, keep, expires_at, created_at, deleted_at) " +
          "SELECT 'ibx_bulk' || i, ?1, 'bulk' || i || '@shellmail.test', 'github.com', 'github.com', 0, ?2, ?3, ?2 FROM n",
      )
      .bind(ownerId, ago(100), ago(101))
      .run();
    const first = (await runRetention(env)).owner_links_cut;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(2100);
    let total = first;
    for (let i = 0; i < 10 && total < 2100; i++) total += (await runRetention(env)).owner_links_cut;
    expect(total).toBe(2100);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes WHERE owner_id = ?").bind(ownerId).first<number>("n"))).toBe(0);
  });

  it("reads the due inboxes off an index that cut inboxes leave", async () => {
    const plan = await env.DB
      .prepare(`EXPLAIN QUERY PLAN SELECT id FROM inboxes WHERE owner_id <> '${DETACHED_OWNER}' AND COALESCE(expires_at, deleted_at) < ? LIMIT 10`)
      .bind(ago(90))
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" ")).toContain("idx_inboxes_link_due");
  });

  it("finds the audit rows to blank by target, not by scanning each owner's whole history", async () => {
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN ${DETACH_AUDIT_SQL}`).bind("[]", ago(90)).all<{ detail: string }>();
    const detail = plan.results.map((r) => r.detail).join(" | ");
    expect(detail).toMatch(/audit_log USING INDEX idx_audit_target \(target=\?\)/);
    expect(detail).not.toMatch(/idx_audit_owner/);
  });

  it("reports the count with the retention run, and nothing else about the inboxes", async () => {
    const m = captureMetrics();
    const { agent_token } = await signup();
    const a = await create(agent_token);
    await endedAgo(a.inbox_id, 91);
    await runRetention(env);
    const run = m.points.filter((p) => p.event === "retention_run");
    expect(run).toHaveLength(1);
    // double1 is 1, then the counts in VALUES order; owner_links_cut is the last.
    expect(run[0]!.doubles.at(-1)).toBe(1);
    expect(JSON.stringify(m.points)).not.toMatch(/ibx_|own_|@|github/);
  });
});

describe("audit rows after the cut", () => {
  it("blanks the inbox id in the owner's audit rows about it, and nothing else", async () => {
    const { owner_key, agent_token } = await signup();
    const old = await create(agent_token);
    const young = await create(agent_token, { for: "gitlab.com" });
    await call("GET", `/v2/inboxes/${old.inbox_id}/code?wait=0`, { token: agent_token });
    // The owner chose a long audit log, so these rows outlive the inbox by far.
    await call("PUT", "/v2/settings", { token: owner_key, body: { audit_retention_days: 3650 } });
    await env.DB.prepare("UPDATE audit_log SET ts = ?").bind(ago(200)).run();
    await endedAgo(old.inbox_id, 91);
    await endedAgo(young.inbox_id, 10);
    const ownerId = (await row(young.inbox_id)).owner_id;
    const rows = () =>
      env.DB.prepare("SELECT action, target FROM audit_log WHERE owner_id = ? ORDER BY id").bind(ownerId).all<{ action: string; target: string | null }>();
    const before = (await rows()).results;
    expect(before.filter((r) => r.target === old.inbox_id).length).toBeGreaterThanOrEqual(2);

    await runRetention(env);

    const after = (await rows()).results;
    expect(after.map((r) => r.action)).toEqual(before.map((r) => r.action));
    expect(after.some((r) => r.target === old.inbox_id)).toBe(false);
    expect(after.filter((r) => r.target === young.inbox_id).length).toBe(before.filter((r) => r.target === young.inbox_id).length);
    expect(JSON.stringify((await call("GET", "/v2/audit", { token: owner_key })).json)).not.toContain(old.inbox_id);
  });
});

describe("the times a cut inbox keeps", () => {
  const MIDNIGHT = /T00:00:00\.000Z$/;
  // Moves every time an owner's activity left behind back by `days`, keeping how far apart they are.
  const shiftBack = async (days: number) => {
    const back = (col: string) => `${col} = strftime('%Y-%m-%dT%H:%M:%fZ', ${col}, '-${days} days')`;
    await env.DB.batch([
      env.DB.prepare(`UPDATE inboxes SET ${["created_at", "expires_at", "deleted_at", "last_wait_at"].map(back).join(", ")}`),
      env.DB.prepare(`UPDATE audit_log SET ${back("ts")}`),
      env.DB.prepare(`UPDATE owners SET ${back("first_inbox_at")}, ${back("first_code_at")} WHERE id <> '${DETACHED_OWNER}'`),
    ]);
  };

  it("keeps only the day it was created and ended, with nothing else to the second", async () => {
    const { owner_key, agent_token } = await signup();
    // The owner chose a long audit log, so its rows about the inbox outlive the link.
    await call("PUT", "/v2/settings", { token: owner_key, body: { audit_retention_days: 3650 } });
    const inbox = await create(agent_token);
    await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: agent_token });
    expect((await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token })).status).toBe(200);
    await shiftBack(100);

    expect((await runRetention(env)).owner_links_cut).toBe(1);

    const cut = await env.DB.prepare("SELECT * FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<Record<string, string | null>>();
    expect(cut!.owner_id).toBe(DETACHED_OWNER);
    const kept = [cut!.created_at, cut!.expires_at, cut!.deleted_at];
    expect(kept.every((t) => t !== null && MIDNIGHT.test(t))).toBe(true);
    // (a) No audit row, the owner's or anyone's, falls in the same second as a kept time, unless it is itself midnight.
    for (const t of kept) {
      const n = await env.DB
        .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE substr(ts, 1, 19) = substr(?, 1, 19) AND ts NOT LIKE '%T00:00:00.000Z'")
        .bind(t)
        .first<number>("n");
      expect(n).toBe(0);
    }
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<number>("n")).toBeGreaterThan(2);
    // (b) The owner's first-inbox and first-code marks are days too, so they match no kept time below a day.
    const firsts = (await env.DB.prepare(`SELECT first_inbox_at, first_code_at FROM owners WHERE id <> '${DETACHED_OWNER}'`).all<Record<string, string | null>>()).results;
    expect(firsts).toHaveLength(1);
    expect(firsts[0]!.first_inbox_at).toMatch(MIDNIGHT);
    for (const t of Object.values(firsts[0]!)) if (t !== null) expect(t).toMatch(MIDNIGHT);
    // (c) When the agent last waited on it, and when the site was last told an outcome (where that column exists), go.
    expect(cut!.last_wait_at).toBeNull();
    if ("site_outcome_at" in cut!) expect(cut!.site_outcome_at).toBeNull();
    // (d) The address is still never handed out again.
    await expect(
      env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, keep, created_at) SELECT 'ibx_z', owner_id, ?, 0, '2026-01-01' FROM tokens LIMIT 1").bind(inbox.address).run(),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("keeps a missing time missing", async () => {
    const { agent_token } = await signup();
    const a = await create(agent_token);
    // Deleted, with no expiry recorded (rows from before the purge set expires_at first).
    await env.DB.prepare("UPDATE inboxes SET created_at = ?, expires_at = NULL, deleted_at = ? WHERE id = ?").bind(ago(92), ago(91), a.inbox_id).run();
    expect((await runRetention(env)).owner_links_cut).toBe(1);
    const cut = await row(a.inbox_id);
    expect(cut.owner_id).toBe(DETACHED_OWNER);
    expect(cut.expires_at).toBeNull();
    expect(cut.deleted_at).toMatch(MIDNIGHT);
    expect(cut.created_at).toMatch(MIDNIGHT);
  });

  it("still finishes the purge of an expired inbox cut before its purge ran", async () => {
    const { agent_token } = await signup();
    const a = await create(agent_token);
    await endedAgo(a.inbox_id, 91, { deleted: false });
    expect((await runRetention(env)).owner_links_cut).toBe(1);
    const cut = await row(a.inbox_id);
    expect(cut.owner_id).toBe(DETACHED_OWNER);
    expect(cut.expires_at).toMatch(MIDNIGHT);
    expect(cut.deleted_at).not.toBeNull();
  });
});

describe("the owner's first-inbox mark", () => {
  it("is stored as a day", async () => {
    const { agent_token } = await signup();
    await create(agent_token);
    const at = await env.DB.prepare(`SELECT first_inbox_at FROM owners WHERE id <> '${DETACHED_OWNER}'`).first<string | null>("first_inbox_at");
    expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  });

  it("is cut to the day for owners marked before, by migration 0020", async () => {
    const { agent_token } = await signup();
    await create(agent_token);
    await env.DB.prepare(`UPDATE owners SET first_inbox_at = '2026-11-02T13:14:15.678Z', first_code_at = '2026-11-03T01:02:03.004Z' WHERE id <> '${DETACHED_OWNER}'`).run();
    const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0020_"))!;
    for (const q of migration.queries) await env.DB.prepare(q).run();
    const o = await env.DB.prepare(`SELECT first_inbox_at, first_code_at FROM owners WHERE id <> '${DETACHED_OWNER}'`).first<Record<string, string>>();
    expect(o).toEqual({ first_inbox_at: "2026-11-02T00:00:00.000Z", first_code_at: "2026-11-03T00:00:00.000Z" });
  });
});

describe("the detached owner", () => {
  const detachOne = async (email = "detached-test@example.com") => {
    const { owner_key, agent_token } = await signup(email);
    const inbox = await create(agent_token);
    await endedAgo(inbox.inbox_id, 91);
    await runRetention(env);
    expect((await row(inbox.inbox_id)).owner_id).toBe(DETACHED_OWNER);
    return { owner_key, agent_token, inbox };
  };

  it("exists from the migration, with no email anyone can use, no key and no tokens", async () => {
    const o = await env.DB.prepare("SELECT * FROM owners WHERE id = ?").bind(DETACHED_OWNER).first<Record<string, unknown>>();
    expect(o).toMatchObject({ tier: "detached", email_verified_at: null, unclaimed_expires_at: null });
    expect(String(o!.email)).toMatch(/\.invalid$/);
    expect(String(o!.owner_key_hash)).not.toMatch(/^[0-9a-f]{64}$/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE owner_id = ?").bind(DETACHED_OWNER).first<number>("n")).toBe(0);
  });

  it("cannot sign up, recover or get a code by its email", async () => {
    const email = (await env.DB.prepare("SELECT email FROM owners WHERE id = ?").bind(DETACHED_OWNER).first<string>("email"))!;
    for (const path of ["/v2/owners", "/v2/owners/recover"]) {
      const r = await call("POST", path, { body: { email } });
      expect(r.status).toBe(400);
      expect(r.json.error).toBe("invalid_email");
    }
    expect((await call("POST", "/v2/owners/verify", { body: { email, code: "123456" } })).status).toBe(400);
  });

  it("cannot authenticate with anything, and is never given a token, session or inbox", async () => {
    for (const token of ["smo_detached:no-key", "smo_", "sma_detached", "detached:no-key"]) {
      expect((await call("GET", "/v2/owner/inboxes", { token })).status).toBe(401);
      expect((await call("GET", "/v2/me", { token })).status).toBe(401);
    }
    const refuse = (sql: string, ...args: unknown[]) => expect(env.DB.prepare(sql).bind(...args).run()).rejects.toThrow(/own_detached|detached/);
    await refuse("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) VALUES ('tok_x', ?, 'h', 'full', '2026-01-01')", DETACHED_OWNER);
    await signup();
    await refuse("UPDATE tokens SET owner_id = ?", DETACHED_OWNER);
    await refuse(
      "INSERT INTO start_sessions (id, secret_hash, user_code, status, owner_id, ip_bucket, created_at, expires_at) VALUES ('ses_x', 'h', 'BCDFGHJK', 'pending', ?, 'b', '2026-01-01', '2999-01-01')",
      DETACHED_OWNER,
    );
    await refuse("INSERT INTO inboxes (id, owner_id, address, keep, created_at) VALUES ('ibx_x', ?, 'x@shellmail.test', 0, '2026-01-01')", DETACHED_OWNER);
    await refuse("UPDATE owners SET tier = 'verified', owner_key_hash = 'abc' WHERE id = ?", DETACHED_OWNER);
    await refuse("UPDATE owners SET owner_key_hash = 'abc' WHERE id = ?", DETACHED_OWNER);
    await refuse("UPDATE owners SET email = 'me@example.com' WHERE id = ?", DETACHED_OWNER);
    await refuse("UPDATE owners SET id = 'own_mine' WHERE id = ?", DETACHED_OWNER);
    await refuse("DELETE FROM owners WHERE id = ?", DETACHED_OWNER);
  });

  it("only takes inboxes that have ended, and never gives one back", async () => {
    const { agent_token } = await signup();
    const live = await create(agent_token);
    await expect(env.DB.prepare("UPDATE inboxes SET owner_id = ? WHERE id = ?").bind(DETACHED_OWNER, live.inbox_id).run()).rejects.toThrow(/detached/);
    const { inbox } = await detachOne();
    const someone = (await row(live.inbox_id)).owner_id;
    await expect(env.DB.prepare("UPDATE inboxes SET owner_id = ? WHERE id = ?").bind(someone, inbox.inbox_id).run()).rejects.toThrow(/detached/);
  });

  it("shows a cut inbox to no one: not the agent, not the owner, not the audit log or /v2/me", async () => {
    const { owner_key, agent_token, inbox } = await detachOne();
    const responses = [
      await call("GET", "/v2/inboxes", { token: agent_token }),
      await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: agent_token }),
      await call("GET", `/v2/inboxes/${inbox.inbox_id}/emails`, { token: agent_token }),
      await call("DELETE", `/v2/inboxes/${inbox.inbox_id}`, { token: agent_token }),
      await call("GET", "/v2/owner/inboxes", { token: owner_key }),
      await call("DELETE", `/v2/owner/inboxes/${inbox.inbox_id}`, { token: owner_key }),
      await call("GET", "/v2/me", { token: agent_token }),
    ];
    for (const r of responses) {
      expect(r.text).not.toContain(inbox.address);
      expect(r.text).not.toContain(DETACHED_OWNER);
    }
    expect(responses[1]!.status).toBe(404);
    expect(responses[5]!.status).toBe(404);
    // The refusals above are logged, but name the inbox only as the agent sent it, on the caller's own rows.
    const audit = (await call("GET", "/v2/audit", { token: owner_key })).text;
    expect(audit).not.toContain(inbox.address);
    expect(audit).not.toContain(DETACHED_OWNER);
  });

  it("is passed by the held-mail digest, telemetry and the per-owner caps", async () => {
    const { agent_token, inbox } = await detachOne();
    // Held-looking mail left on a cut inbox (a purge that never finished) is nobody's to be told about.
    await env.DB
      .prepare("INSERT INTO messages (id, inbox_id, received_at, held_reason, sender_verified) VALUES ('em_x', ?, ?, 'sign_in', 1)")
      .bind(inbox.inbox_id, new Date().toISOString())
      .run();
    await env.DB.prepare("UPDATE inboxes SET deleted_at = NULL WHERE id = ?").bind(inbox.inbox_id).run();
    const { memoryOutbox } = await import("../src/mailer");
    memoryOutbox.length = 0;
    await sendHeldDigests(env);
    expect(memoryOutbox).toHaveLength(0);
    expect((await buildReport(env.DB)).inbox_count_bucket).toBe(0);
    // The owner's caps: the cut inbox counts toward none of them.
    for (let i = 0; i < 2; i++) await create(agent_token);
    const r = await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "github.com" } });
    expect(r.json.error).toBe("site_cap_reached");
    expect(r.json.message).toMatch(/created 2 inboxes/);
  });

  it("does not let mail in to a cut inbox's address", async () => {
    const { inbox } = await detachOne();
    const r = await deliver({ from: "a@github.com", to: inbox.address, subject: "Code", text: "Your code is 482913", auth: pass("github.com") });
    expect(r.rejected).not.toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE inbox_id = ?").bind(inbox.inbox_id).first<number>("n")).toBe(0);
  });

  it("never hands a cut inbox's address out again", async () => {
    const { inbox } = await detachOne();
    const { agent_token } = await signup("other@example.com");
    // The next address draw is the cut inbox's own: it is refused, and another is drawn.
    const local = inbox.address.split("@")[0]!;
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const real = crypto.getRandomValues.bind(crypto);
    let forced = false;
    vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: Uint8Array) => {
      if (array.length !== 10 || forced) return real(array);
      forced = true;
      for (let i = 0; i < 10; i++) array[i] = alphabet.indexOf(local[i]!);
      return array;
    }) as typeof crypto.getRandomValues);
    const fresh = await create(agent_token, { for: "github.com" });
    expect(forced).toBe(true);
    expect(fresh.address).not.toBe(inbox.address);
    await expect(
      env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, keep, created_at) SELECT 'ibx_y', owner_id, ?, 0, '2026-01-01' FROM tokens LIMIT 1").bind(inbox.address).run(),
    ).rejects.toThrow(/UNIQUE/);
  });
});
