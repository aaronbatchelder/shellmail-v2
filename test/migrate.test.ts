// test/migrate.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildImport } from "../scripts/lib/migrate";
import { literal, render, type Stmt } from "../scripts/lib/sql";
import { checkMapping } from "../scripts/lib/v1-rows";
import { sha256Hex } from "../src/lib/crypto";
import { call, signup } from "./helpers";
import { NOW, TOKENS, addresses, mail, sent, webhooks } from "./fixtures/v1-rows";

const REDACT_KEY = "test-redaction-key-0123456789abcdef";
const apply = (statements: Stmt[]) => env.DB.batch(statements.map((s) => env.DB.prepare(s.sql).bind(...s.params)));
const migrate = (o: { redact?: boolean; format?: "plaintext" | "sha256_hex"; rows?: typeof addresses; hooks?: typeof webhooks; namesOnly?: boolean } = {}) =>
  buildImport(
    { addresses: o.rows ?? addresses, mail, sent, webhooks: o.hooks ?? webhooks, held_names: [{ local: "held-name" }] },
    { token_format: o.format ?? "plaintext" },
    { domain: "shellmail.test", now: NOW, redact: o.redact, namesOnly: o.namesOnly, redactKey: o.redact ? REDACT_KEY : undefined },
  );
// Each pre-check returns one row { check_name, n }.
const precheck = async (stmts: Stmt[]) =>
  Object.fromEntries(await Promise.all(stmts.map(async (s) => {
    const row = (await env.DB.prepare(s.sql).bind(...s.params).first<{ check_name: string; n: number }>())!;
    return [row.check_name, row.n];
  })));
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const TABLES = ["owners", "tokens", "inboxes", "messages", "extractions", "v1_bodies", "search_text", "sent_messages", "webhooks", "v1_reserved_names"];
const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count(t)])));

describe("buildImport", () => {
  it("makes one owner per recovery email and a Full token with its plan's quota per address", async () => {
    const { statements, report } = await migrate();
    await apply(statements);
    expect(report).toMatchObject({ addresses: 4, owners: 3, plans: { free: 2, reef: 1, shell: 1 }, mail: 2, sent: 1, webhooks: 1, reserved_names: 6 });
    expect(report.notes).toEqual({ recovery_unverified: 3 });
    expect(report.skipped).toEqual({
      address_unsupported: 1, recovery_email_invalid: 1, plan_unknown_used_free: 1,
      mail_older_than_ttl: 1, mail_without_address: 1, webhook_url_refused: 1,
    });
    const tokens = (await env.DB.prepare("SELECT t.label, t.profile, t.send_quota_daily, t.v1_plan, o.email FROM tokens t JOIN owners o ON o.id = t.owner_id ORDER BY t.label").all()).results;
    expect(tokens).toEqual([
      { label: "alpha@shellmail.test", profile: "full", send_quota_daily: 10, v1_plan: "free", email: "owner@example.com" },
      { label: "beta@shellmail.test", profile: "full", send_quota_daily: 100, v1_plan: "reef", email: "owner@example.com" },
      { label: "gamma@shellmail.test", profile: "full", send_quota_daily: 50, v1_plan: "shell", email: "other@example.org" },
      { label: "weird@shellmail.test", profile: "full", send_quota_daily: 10, v1_plan: "free", email: "w@example.com" },
    ]);
    const inbox = await env.DB.prepare("SELECT keep, expires_at, origin, message_ttl_days FROM inboxes WHERE address = 'beta@shellmail.test'").first();
    expect(inbox).toEqual({ keep: 1, expires_at: null, origin: "v1", message_ttl_days: 7 });
  });

  it("lets migrated tokens work on the v1 paths, with the mail as v1 had it", async () => {
    await apply((await migrate()).statements);
    const list = await call("GET", "/api/mail?archived=true", { token: TOKENS.alpha });
    expect(list.json.emails).toMatchObject([{ subject: "Long", is_read: false, is_archived: true }]);
    const inbox = (await call("GET", "/api/mail", { token: TOKENS.alpha })).json.emails;
    expect(inbox).toMatchObject([{ from_addr: "noreply@github.com", otp_code: "482913", otp_link: "https://github.com/verify?t=1", is_read: true, sender_verified: false, flags: ["migrated", "sender_unverified"] }]);
    const long = await call("GET", `/api/mail/${list.json.emails[0].id}`, { token: TOKENS.alpha });
    expect(long.json.body_text).toBe(mail[1]!.body_text); // reassembled from two chunks
    expect((await call("GET", "/api/mail/otp", { token: TOKENS.alpha })).json).toMatchObject({ found: true, code: "482913" });
    expect((await call("GET", "/api/webhook", { token: TOKENS.beta })).json.url).toBe("https://hooks.example.com/beta");
    expect((await call("GET", "/api/mail/sent", { token: TOKENS.beta })).json.sent_count).toBe(1);
    // A sent message from an hour ago counts against today's quota.
    expect((await call("GET", "/api/auth/status", { token: TOKENS.beta })).json).toMatchObject({ plan: "reef", daily_limit: 100, sent_today: 1 });
  });

  it("never shows migrated mail through the Sandbox view: its senders are unverified", async () => {
    await apply((await migrate()).statements);
    const inbox = await env.DB.prepare("SELECT id FROM inboxes WHERE address = 'alpha@shellmail.test'").first<{ id: string }>();
    const r = await call("GET", `/v2/inboxes/${inbox!.id}/code?wait=0`, { token: TOKENS.alpha });
    expect(r.json.error).toBe("ignored_unverified");
    expect(r.text).not.toContain("482913");
  });

  it("can run again: nothing doubles, and nothing users changed in v2 comes back", async () => {
    await apply((await migrate()).statements);
    const before = await counts();
    // In v2 since: alpha deleted one message and recovered a new token; gamma deleted its address.
    const alpha = (await call("GET", "/api/mail", { token: TOKENS.alpha })).json.emails[0].id;
    await call("DELETE", `/api/mail/${alpha}`, { token: TOKENS.alpha });
    await call("DELETE", "/api/addresses/me", { token: TOKENS.gamma });
    await apply((await migrate()).statements);
    const after = await counts();
    expect(after).toEqual({ ...before, messages: before.messages - 1, extractions: before.extractions - 2, v1_bodies: before.v1_bodies - 1, search_text: before.search_text - 1 });
    expect((await call("GET", "/api/mail", { token: TOKENS.gamma })).status).toBe(401);
    const long = (await env.DB.prepare("SELECT length(body_text) AS n FROM v1_bodies").first<{ n: number }>())!.n;
    expect(long).toBe(25_000);
  });

  it("joins a v2 owner with the same email only when v1 had verified it, and pre-checks count the rest", async () => {
    const { owner_key } = await signup("owner@example.com");
    const built = await migrate();
    // alpha's recovery email (unverified in v1) belongs to a v2 owner now: not joined.
    expect(await precheck(built.precheck)).toEqual({ address_conflicts_1: 0, unverified_joins_1: 1 });
    await apply(built.statements);
    // What step 7 of docs/migration.md checks: tokens created = report.addresses minus unverified_joins.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE v1_plan IS NOT NULL").first<{ n: number }>())!.n).toBe(built.report.addresses - 1);
    const labels = (await call("GET", "/v2/tokens", { token: owner_key })).json.tokens.map((t: any) => t.label).sort();
    expect(labels).toEqual(["beta@shellmail.test", "default"]);
    expect((await call("GET", "/api/mail", { token: TOKENS.alpha })).status).toBe(401);
    // Its name stays held for the owner's decision.
    expect(await env.DB.prepare("SELECT reason FROM v1_reserved_names WHERE local = 'alpha'").first()).toEqual({ reason: "v1_live" });
  });

  it("opts a joined v2 owner in to Full tokens, as it does a new one", async () => {
    await signup("owner@example.com");
    await apply((await migrate()).statements);
    const row = await env.DB.prepare("SELECT full_tokens_allowed FROM owners WHERE email = 'owner@example.com'").first();
    expect(row).toEqual({ full_tokens_allowed: 1 });
    // An owner nothing was joined to is left as it was.
    await signup("bystander@example.com");
    await apply((await migrate()).statements);
    expect(await env.DB.prepare("SELECT full_tokens_allowed FROM owners WHERE email = 'bystander@example.com'").first()).toEqual({ full_tokens_allowed: 0 });
  });

  it("fails, never skips, when v2 already gave one of the addresses to someone else", async () => {
    await signup("someone@example.com");
    const owner = (await env.DB.prepare("SELECT id FROM owners WHERE email = 'someone@example.com'").first<{ id: string }>())!.id;
    await env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, keep, created_at) VALUES ('ibx_taken', ?, 'beta@shellmail.test', 1, ?)").bind(owner, NOW).run();
    const built = await migrate();
    expect((await precheck(built.precheck)).address_conflicts_1).toBe(1);
    await expect(apply(built.statements)).rejects.toThrow(/UNIQUE constraint failed: inboxes.address/);
  });

  it("holds every v1 name, live or held, so no one can choose it in v2", async () => {
    const built = await migrate({ namesOnly: true });
    expect(built.statements.every((st) => st.sql.startsWith("INSERT OR IGNORE INTO v1_reserved_names"))).toBe(true);
    await apply(built.statements);
    const held = (await env.DB.prepare("SELECT local, reason FROM v1_reserved_names ORDER BY local").all()).results;
    expect(held).toEqual([
      { local: "alpha", reason: "v1_live" }, { local: "beta", reason: "v1_live" }, { local: "gamma", reason: "v1_live" },
      { local: "held-name", reason: "v1_held" }, { local: "nomail", reason: "v1_live" }, { local: "weird", reason: "v1_live" },
    ]);
    const { owner_key } = await signup("new@example.com");
    await env.DB.prepare("UPDATE owners SET full_tokens_allowed = 1").run();
    for (const name of ["held-name", "nomail"]) {
      expect((await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full", address: name } })).json.error).toBe("address_taken");
    }
    expect((await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full", address: "fresh-name" } })).status).toBe(201);
  });

  it("notes, and still migrates, an address whose recovery email is on a ShellMail domain", async () => {
    const rows = [{ ...addresses[0]!, recovery_email: "agent@shellmail.test" }];
    const { report, statements } = await migrate({ rows });
    expect(report.notes).toMatchObject({ recovery_email_reserved: 1 });
    await apply(statements);
    expect((await call("GET", "/api/mail", { token: TOKENS.alpha })).status).toBe(200);
  });

  it("treats TRY_DOMAIN as ours: no webhook to it, and a recovery email on it is noted", async () => {
    const rows = [{ ...addresses[1]!, recovery_email: "agent@try-shellmail.com" }];
    const hooks = [{ address: "beta@shellmail.ai", url: "https://hooks.try-shellmail.com/x", secret: "s" }];
    const { report } = await buildImport(
      { addresses: rows, webhooks: hooks },
      { token_format: "plaintext" },
      { domain: "shellmail.test", now: NOW, tryDomain: "try-shellmail.com" },
    );
    expect(report.skipped).toMatchObject({ webhook_url_refused: 1 });
    expect(report.notes).toMatchObject({ recovery_email_reserved: 1 });
    expect(report.webhooks).toBe(0);
  });

  it("on a re-run takes v1's newer token, plan and webhook, unless v2 changed them since", async () => {
    await apply((await migrate()).statements);
    // In v1 between the two runs: beta recovered a new token and moved its webhook.
    const beta2 = "sm_beta2222222222222222222222222";
    const rows = addresses.map((a) => (a.address.startsWith("beta@") ? { ...a, token: beta2 } : a));
    const hooks = webhooks.map((w) => (w.address.startsWith("beta@") ? { ...w, url: "https://hooks.example.com/beta-2" } : w));
    await apply((await migrate({ rows, hooks })).statements);
    expect((await call("GET", "/api/mail", { token: TOKENS.beta })).status).toBe(401);
    expect((await call("GET", "/api/webhook", { token: beta2 })).json.url).toBe("https://hooks.example.com/beta-2");
    // Then the user changed the webhook in v2: a third run leaves it alone.
    await call("PUT", "/api/webhook", { token: beta2, body: { url: "https://mine.example.com/hook" } });
    await apply((await migrate({ rows })).statements);
    expect((await call("GET", "/api/webhook", { token: beta2 })).json.url).toBe("https://mine.example.com/hook");
  });

  it("makes migrated subjects and senders searchable in any case, non-ASCII too, as inbound mail is", async () => {
    const rows = [{ ...mail[0]!, subject: "ÄRGER im Büro", from_name: "Jürgen", body_text: "nothing", body_html: null }];
    await apply((await buildImport({ addresses, mail: rows }, { token_format: "plaintext" }, { domain: "shellmail.test", now: NOW })).statements);
    for (const q of ["ärger", "BÜRO", "jürgen"]) {
      expect((await call("GET", `/api/mail/search?q=${encodeURIComponent(q)}`, { token: TOKENS.alpha })).json.count, q).toBe(1);
    }
  });

  it("accepts tokens v1 kept as SHA-256 hex", async () => {
    const rows = await Promise.all(addresses.slice(0, 1).map(async (a) => ({ ...a, token: await sha256Hex(a.token) })));
    await apply((await migrate({ format: "sha256_hex", rows })).statements);
    expect((await call("GET", "/api/mail", { token: TOKENS.alpha })).status).toBe(200);
  });

  it("redacts for staging: no address, email, token, subject or body survives", async () => {
    const { statements } = await migrate({ redact: true });
    await apply(statements);
    const dump = JSON.stringify(await Promise.all(TABLES.map((t) => env.DB.prepare(`SELECT * FROM ${t}`).all())));
    const forbidden = [
      "alpha", "beta", "gamma", "Owner@", "owner@example.com", "Your code", "482913", "hooks.example.com", "user@example.com", "friend@", "😀",
      // Headers and domains: message ids, sender domains and sites, link hosts.
      "<m1@github.com>", "m1@github", "s1@shellmail", "github.com", "GitHub", "example.net", "verify?t=1",
    ];
    for (const secret of forbidden) {
      expect(dump, secret).not.toContain(secret);
    }
    for (const t of Object.values(TOKENS)) expect((await call("GET", "/api/mail", { token: t })).status).toBe(401);
    // Same shape: owners grouped, sizes kept.
    expect(await counts()).toMatchObject({ owners: 3, tokens: 4, messages: 2 });
    expect((await env.DB.prepare("SELECT MAX(length(body_text)) AS n FROM v1_bodies").first<{ n: number }>())!.n).toBe(25_000);
  });
});

describe("the delta run", () => {
  const row = (id: string, o: Partial<(typeof mail)[number]> = {}) =>
    ({ ...mail[0]!, id, subject: `S ${id}`, received_at: "2026-12-28T10:00:00Z", message_id: `<${id}@example.net>`, is_read: 0, is_archived: 0, ...o });
  const run = (rows: (typeof mail)[number][]) =>
    buildImport({ addresses, mail: rows }, { token_format: "plaintext" }, { domain: "shellmail.test", now: NOW }).then((b) => apply(b.statements));
  const ids = async () =>
    (await env.DB.prepare("SELECT b.v1_id, m.read_at IS NOT NULL AS r, m.archived_at IS NOT NULL AS a FROM messages m JOIN v1_bodies b ON b.message_id = m.id ORDER BY b.v1_id").all()).results;

  it("drops mail v1 no longer has, unless changed in v2, and carries v1's read and archive marks", async () => {
    await run([row("d1"), row("d2"), row("d3")]);
    // In v2 meanwhile: the user marked d3 read.
    const d3 = (await call("GET", "/api/mail", { token: TOKENS.alpha })).json.emails.find((e: any) => e.subject === "S d3").id;
    await call("PATCH", `/api/mail/${d3}`, { token: TOKENS.alpha, body: { is_read: true } });
    // In v1 meanwhile: d1 and d3 deleted, d2 read and archived.
    await run([row("d2", { is_read: 1, is_archived: 1 })]);
    expect(await ids()).toEqual([{ v1_id: "d2", r: 1, a: 1 }, { v1_id: "d3", r: 1, a: 0 }]);
    // Nothing of d1 is left behind, and v1's own deletion is no tombstone.
    for (const t of ["extractions", "search_text"]) {
      expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE message_id NOT IN (SELECT id FROM messages)`).first<{ n: number }>())!.n, t).toBe(0);
    }
    expect(await count("v1_deletions")).toBe(0);
    expect(await count("v1_delta")).toBe(0);
    // v1 marking d2 unread again comes through too.
    await run([row("d2")]);
    expect((await ids())[0]).toEqual({ v1_id: "d2", r: 0, a: 0 });
  });

  it("drops nothing when the export has no mail at all (a broken mail query must not empty v2)", async () => {
    await run([row("d1")]);
    await run([]);
    expect(await ids()).toEqual([{ v1_id: "d1", r: 0, a: 0 }]);
  });
});

describe("NUL characters", () => {
  it("are dropped before a long body is cut into pieces, so every piece still appends", async () => {
    const body = "a\0b" + "Z".repeat(25_000) + "END";
    const { statements } = await buildImport(
      {
        addresses: [addresses[1]!],
        mail: [{ ...mail[0]!, id: "nul", address: "beta@shellmail.ai", subject: "s\0s", body_text: body, body_html: null, received_at: NOW }],
      },
      { token_format: "plaintext" },
      { domain: "shellmail.test", now: NOW },
    );
    // As the operator applies it: rendered SQL, where NUL cannot survive.
    for (const s of statements) await env.DB.prepare(render(s)).run();
    const row = await env.DB.prepare("SELECT length(body_text) AS n, substr(body_text, -3) AS tail FROM v1_bodies").first();
    expect(row).toEqual({ n: Array.from(body).length - 1, tail: "END" });
    // Search text: subject and sender, then the body capped at 20,000 characters; its pieces append the same way.
    const st = (await env.DB.prepare("SELECT body FROM search_text").first<{ body: string }>())!.body;
    expect(st.startsWith("ss\n")).toBe(true);
    expect(st.slice(st.lastIndexOf("\n") + 1)).toBe("ab" + "z".repeat(19_998));
  });
});

describe("redaction", () => {
  const build = (key: string | undefined, extra: { mail?: typeof mail; webhooks?: typeof webhooks; addresses?: typeof addresses } = {}) =>
    buildImport(
      { addresses: extra.addresses ?? addresses, mail: extra.mail ?? mail, webhooks: extra.webhooks ?? [] },
      { token_format: "plaintext" },
      { domain: "shellmail.test", now: NOW, redact: true, redactKey: key },
    );

  it("needs a key of at least 32 characters", async () => {
    await expect(build(undefined)).rejects.toThrow(/redactKey/);
    await expect(build("short")).rejects.toThrow(/redactKey/);
  });

  it("hides letters in codes, v1's mail ids, and keys thread ids so a known Message-ID cannot be matched", async () => {
    const rows = [{ ...mail[0]!, otp_code: "AB12cd" }];
    await apply((await build(REDACT_KEY, { mail: rows })).statements);
    expect(await env.DB.prepare("SELECT value FROM extractions WHERE kind = 'code'").first()).toEqual({ value: "XX00XX" });
    const b = (await env.DB.prepare("SELECT v1_id FROM v1_bodies").first<{ v1_id: string }>())!.v1_id;
    expect(b).not.toBe("m1");
    const { stableId } = await import("../src/lib/crypto");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?").bind(await stableId("em", "m1")).first()).toEqual({ n: 0 });
    const t1 = (await env.DB.prepare("SELECT thread_id FROM messages").first<{ thread_id: string }>())!.thread_id;
    const { threadIdOf } = await import("../src/lib/threads");
    expect(t1).not.toBe(await threadIdOf({ messageId: "<m1@github.com>", inReplyTo: null }, "x"));
    const other = await build("another-redaction-key-0123456789abcdef", { mail: rows });
    const sql = other.statements.map(render).join("\n");
    expect(sql).not.toContain(t1);
  });

  it("names tokens after their redacted address, so the rollback export finds them in staging", async () => {
    await apply((await build(REDACT_KEY, { mail: [] })).statements);
    const { EXPORT_QUERIES, v1TokenPairs } = await import("../scripts/lib/export-back");
    const addrs = (await env.DB.prepare(EXPORT_QUERIES.v1_addresses).all<{ address: string }>()).results.map((r) => r.address);
    const states = (await env.DB.prepare(EXPORT_QUERIES.v1_tokens).bind(await v1TokenPairs(addrs)).all<{ profile: string | null }>()).results;
    expect(states.length).toBe(4);
    expect(states.every((t) => t.profile === "full")).toBe(true);
  });

  it("names the test address's webhook after the address it really has", async () => {
    const test = { address: "contract-test@shellmail.test", token: "sm_test000000000000000000000000001", recovery_email: "t@example.com", plan: "reef", created_at: null, recovery_verified: 1, synthetic: true };
    const hooks = [{ address: "contract-test@shellmail.test", url: "https://hooks.example.com/t", secret: "s" }];
    await apply((await build(REDACT_KEY, { addresses: [...addresses, test], mail: [], webhooks: hooks })).statements);
    const { stableId } = await import("../src/lib/crypto");
    expect(await env.DB.prepare("SELECT id FROM webhooks").first()).toEqual({ id: await stableId("whk", "contract-test@shellmail.test") });
  });
});

describe("Stage A owners", () => {
  it("never joins a token to an unclaimed owner, even on a verified recovery email", async () => {
    await env.DB.prepare("INSERT INTO owners (id, email, owner_key_hash, tier, unclaimed_expires_at, created_at) VALUES ('own_unclaimed', 'owner@example.com', 'x', 'unclaimed', '2999-01-01T00:00:00.000Z', ?)").bind(NOW).run();
    await apply((await migrate()).statements);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE owner_id = 'own_unclaimed'").first<{ n: number }>())!.n).toBe(0);
    expect((await call("GET", "/api/mail", { token: TOKENS.beta })).status).toBe(401);
  });
});

describe("sql rendering", () => {
  it("quotes values and checks the placeholder count", () => {
    expect(literal("it's")).toBe("'it''s'");
    expect(literal(null)).toBe("NULL");
    expect(literal("a\0b")).toBe("'ab'");
    expect(render({ sql: "INSERT INTO t VALUES (?, ?)", params: ["x", 1] })).toBe("INSERT INTO t VALUES ('x', 1);");
    expect(() => render({ sql: "SELECT ?", params: [] })).toThrow();
    expect(() => render({ sql: "SELECT 1", params: [1] })).toThrow();
  });

  it("keeps every statement under D1's 100 KB limit", async () => {
    const { statements } = await migrate();
    for (const s of statements) expect(new TextEncoder().encode(render(s)).byteLength).toBeLessThan(100_000);
  });
});

describe("checkMapping", () => {
  it("accepts only single SELECTs and a known token format", () => {
    expect(() => checkMapping({ token_format: "bcrypt", queries: { addresses: "SELECT 1" } })).toThrow();
    expect(() => checkMapping({ token_format: "plaintext", queries: { addresses: "DELETE FROM x" } })).toThrow();
    expect(() => checkMapping({ token_format: "plaintext", queries: { addresses: "SELECT 1; DROP TABLE x" } })).toThrow();
    expect(checkMapping({ token_format: "plaintext", queries: { addresses: "SELECT 1" } }).token_format).toBe("plaintext");
  });
});

describe("review 7", () => {
  const one = (extra: { mail?: typeof mail; sent?: typeof sent; addresses?: typeof addresses; webhooks?: typeof webhooks } = {}, o: { redact?: boolean } = {}) =>
    buildImport(
      { addresses: extra.addresses ?? [addresses[1]!], mail: extra.mail ?? [], sent: extra.sent ?? [], webhooks: extra.webhooks ?? [] },
      { token_format: "plaintext" },
      { domain: "shellmail.test", now: NOW, redact: o.redact, redactKey: o.redact ? REDACT_KEY : undefined },
    );
  const bytes = (s: Stmt) => new TextEncoder().encode(render(s)).byteLength;

  it("keeps a large text-and-HTML body, and a large sent mail, under 100 KB per statement, and whole", async () => {
    const cjk = "漢".repeat(30_000); // 90 KB of UTF-8
    const html = `<p>${"字".repeat(30_000)}</p>`;
    const { statements } = await one({
      mail: [{ ...mail[0]!, id: "big", address: "beta@shellmail.ai", body_text: cjk, body_html: html, received_at: NOW }],
      sent: [{ ...sent[0]!, body_text: cjk, body_html: html }],
    });
    for (const s of statements) expect(bytes(s), s.sql.slice(0, 60)).toBeLessThan(100_000);
    for (const s of statements) await env.DB.prepare(render(s)).run();
    expect(await env.DB.prepare("SELECT body_text = ? AS t, body_html = ? AS h FROM v1_bodies").bind(cjk, html).first()).toEqual({ t: 1, h: 1 });
    expect(await env.DB.prepare("SELECT body_text = ? AS t, body_html = ? AS h FROM sent_messages").bind(cjk, html).first()).toEqual({ t: 1, h: 1 });
    // A second run appends nothing.
    for (const s of statements) await env.DB.prepare(render(s)).run();
    expect(await env.DB.prepare("SELECT length(body_html) AS n FROM sent_messages").first<number>("n")).toBe(Array.from(html).length);
    // A null HTML part stays null.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM v1_bodies WHERE body_html IS NULL").first<number>("n")).toBe(0);
  });

  it("keeps a missing HTML part null", async () => {
    await apply((await one({ mail: [{ ...mail[0]!, address: "beta@shellmail.ai", body_html: null, received_at: NOW }], sent: [{ ...sent[0]!, body_html: null }] })).statements);
    expect(await env.DB.prepare("SELECT body_html FROM v1_bodies").first()).toEqual({ body_html: null });
    expect(await env.DB.prepare("SELECT body_html FROM sent_messages").first()).toEqual({ body_html: null });
  });

  it("skips an address with no @ instead of cutting its last character", async () => {
    const { report } = await one({ addresses: [{ ...addresses[1]!, address: "alice" }] });
    expect(report.addresses).toBe(0);
    expect(report.skipped.address_unsupported).toBe(1);
  });

  it("names tokens after the v2 address even when v1's domain differs, so the rollback export finds them", async () => {
    await apply((await one({ addresses: addresses.slice(0, 3) })).statements);
    const { EXPORT_QUERIES, v1TokenPairs } = await import("../scripts/lib/export-back");
    const addrs = (await env.DB.prepare(EXPORT_QUERIES.v1_addresses).all<{ address: string }>()).results.map((r) => r.address);
    const states = (await env.DB.prepare(EXPORT_QUERIES.v1_tokens).bind(await v1TokenPairs(addrs)).all<{ profile: string | null }>()).results;
    expect(states.map((t) => t.profile)).toEqual(["full", "full", "full"]);
  });

  it("gives each redacted address, owner and webhook the same stand-in whatever the row order or other rows", async () => {
    const hooks = [{ address: "beta@shellmail.ai", url: "https://hooks.example.com/beta", secret: "s" }];
    const names = async (rows: typeof addresses) => {
      const { statements } = await one({ addresses: rows, webhooks: hooks }, { redact: true });
      const sql = statements.map(render).join("\n");
      return { inboxes: sql.match(/u-[a-z2-7]{12}@shellmail\.test/g)!.sort(), owners: [...new Set(sql.match(/o-[a-z2-7]{12}@example\.invalid/g))].sort(), hook: sql.match(/https:\/\/h-[a-z2-7]{12}\.example\.com\/hook/g) };
    };
    const all = await names(addresses.slice(0, 3));
    const fewer = await names([addresses[2]!, addresses[1]!]);
    expect(fewer.hook).toEqual(all.hook);
    expect(all.inboxes).toEqual(expect.arrayContaining(fewer.inboxes));
    expect(all.owners).toEqual(expect.arrayContaining(fewer.owners));
  });
});
