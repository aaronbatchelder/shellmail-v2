// node --test scripts/abuse-scripts.test.mjs
// The admin scripts for site opt-outs and blocking an owner, run against an in-memory SQLite database with every
// migration applied, in place of `wrangler d1 execute`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sqlString, d1Args } from "./lib/d1.mjs";
import { siteOf, main as optoutMain } from "./site-optout.mjs";
import { main as blockMain } from "./block-owner.mjs";

function freshDb() {
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(f, dir), "utf8"));
  return db;
}

// Stands in for wrangler's --json output: one result set per statement.
function runner(db) {
  const calls = [];
  const run = (sql) => {
    calls.push(sql);
    if (/^\s*SELECT/i.test(sql)) return [{ results: db.prepare(sql).all(), success: true }];
    db.exec(sql);
    return [{ results: [], success: true }];
  };
  return { run, calls };
}

function capture() {
  const lines = [];
  return { log: (...a) => lines.push(a.join(" ")), text: () => lines.join("\n") };
}

const NOW = new Date().toISOString();
const LATER = new Date(Date.now() + 3_600_000).toISOString();

function seedOwner(db, { id = "own_aaaaaaaaaaaaaaaa", email = "owner@example.com", tier = "verified" } = {}) {
  db.prepare("INSERT INTO owners (id, email, owner_key_hash, tier, created_at) VALUES (?, ?, ?, ?, ?)").run(id, email, `h-${id}`, tier, NOW);
  db.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) VALUES (?, ?, ?, 'sandbox', ?)").run(`tok_${id.slice(4)}`, id, `t1-${id}`, NOW);
  db.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at, revoked_at) VALUES (?, ?, ?, 'sandbox', ?, ?)").run(`tok_r${id.slice(5)}`, id, `t2-${id}`, NOW, NOW);
  const inbox = (n, expires) =>
    db.prepare("INSERT INTO inboxes (id, owner_id, address, for_domain, site_key, expires_at, created_at) VALUES (?, ?, ?, 'acme.com', 'acme.com', ?, ?)")
      .run(`ibx_${n}${id.slice(5)}`, id, `${n}${id.slice(5, 14)}@shellmail.test`, expires, NOW);
  inbox("a", LATER);
  inbox("b", null); // kept
  inbox("c", "2026-01-01T00:00:00.000Z"); // already ended
  db.prepare("INSERT INTO owner_codes (email, purpose, code_hash, expires_at) VALUES (?, 'recover', 'x', ?)").run(email, LATER);
  return id;
}

test("sqlString quotes for SQLite, and d1Args targets local unless --remote", () => {
  assert.equal(sqlString("it's"), "'it''s'");
  assert.equal(sqlString(null), "NULL");
  assert.deepEqual(d1Args("SELECT 1", { remote: false, env: "production" }), ["wrangler", "d1", "execute", "shellmail-v2", "--local", "--json", "--command", "SELECT 1"]);
  assert.deepEqual(d1Args("SELECT 1", { remote: true, env: "staging" }).slice(3), ["shellmail-v2-staging", "--remote", "--json", "--command", "SELECT 1", "--env", "staging"]);
});

test("siteOf: the registrable domain, or null for what can't be opted out", () => {
  assert.equal(siteOf("acme.com"), "acme.com");
  assert.equal(siteOf("https://WWW.Acme.com/x"), "acme.com");
  assert.equal(siteOf("login.acme.co.uk"), "acme.co.uk");
  for (const bad of ["127.0.0.1", "localhost", "co.uk", "x.internal", "acme.com:8443", "", "a'b.com"]) assert.equal(siteOf(bad), null, bad);
});

test("site-optout add is a dry run until --apply, then records a manual opt-out once", async () => {
  const db = freshDb();
  const { run } = runner(db);
  const out = capture();
  await optoutMain(["add", "https://www.acme.com/"], { run, log: out.log });
  assert.match(out.text(), /dry run/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_optouts").get().n, 0);

  await optoutMain(["add", "acme.com", "--apply"], { run, log: out.log });
  await optoutMain(["add", "acme.com", "--apply"], { run, log: out.log });
  assert.deepEqual(db.prepare("SELECT site, source FROM site_optouts").all().map((r) => ({ ...r })), [{ site: "acme.com", source: "manual" }]);

  const listed = capture();
  await optoutMain(["list"], { run, log: listed.log });
  assert.match(listed.text(), /acme\.com\s+manual/);

  await optoutMain(["remove", "acme.com", "--apply"], { run, log: out.log });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM site_optouts").get().n, 0);
});

test("site-optout refuses a bad domain or action before touching the database", async () => {
  const { run, calls } = runner(freshDb());
  await assert.rejects(optoutMain(["add", "localhost", "--apply"], { run, log: () => {} }), /registrable domain/);
  await assert.rejects(optoutMain(["frob", "acme.com"], { run, log: () => {} }), /add, remove or list/);
  assert.equal(calls.length, 0);
});

test("block-owner by owner id: a dry run changes nothing and says what it would do", async () => {
  const db = freshDb();
  const id = seedOwner(db);
  const { run } = runner(db);
  const out = capture();
  await blockMain([id], { run, log: out.log, now: () => NOW });
  assert.match(out.text(), /dry run/i);
  assert.match(out.text(), /live tokens: 1/);
  assert.match(out.text(), /live inboxes: 2/);
  assert.equal(db.prepare("SELECT tier FROM owners WHERE id = ?").get(id).tier, "verified");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_log").get().n, 0);
});

test("block-owner --apply blocks the owner, revokes its tokens, ends its live inboxes and writes an admin log row", async () => {
  const db = freshDb();
  const id = seedOwner(db);
  const other = seedOwner(db, { id: "own_bbbbbbbbbbbbbbbb", email: "other@example.com" });
  const { run } = runner(db);
  const out = capture();
  await blockMain([id, "--apply", "--reason", "abuse report 2026-12-29"], { run, log: out.log, now: () => NOW });

  const owner = db.prepare("SELECT tier, blocked_at FROM owners WHERE id = ?").get(id);
  assert.equal(owner.tier, "blocked");
  assert.equal(owner.blocked_at, NOW);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE owner_id = ? AND revoked_at IS NULL").get(id).n, 0);
  const live = db.prepare("SELECT COUNT(*) AS n FROM inboxes WHERE owner_id = ? AND (expires_at IS NULL OR expires_at > ?)").get(id, NOW).n;
  assert.equal(live, 0);
  // The inbox that had already ended keeps its own end time.
  assert.equal(db.prepare("SELECT expires_at FROM inboxes WHERE id = ?").get(`ibx_c${id.slice(5)}`).expires_at, "2026-01-01T00:00:00.000Z");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM owner_codes WHERE email = 'owner@example.com'").get().n, 0);

  // In the global admin log, not the owner's own audit log (which its retention setting prunes and /v2/audit shows).
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log").get().n, 0);
  const a = db.prepare("SELECT ts, owner_id, action, target, detail_json FROM admin_log").get();
  assert.equal(a.ts, NOW);
  assert.equal(a.owner_id, id);
  assert.equal(a.action, "admin.owner_blocked");
  assert.deepEqual(JSON.parse(a.detail_json), { via: "scripts/block-owner.mjs", tokens_revoked: 1, inboxes_ended: 2, reason: "abuse report 2026-12-29" });

  // Nobody else is touched.
  assert.equal(db.prepare("SELECT tier FROM owners WHERE id = ?").get(other).tier, "verified");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE owner_id = ? AND revoked_at IS NULL").get(other).n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM owner_codes WHERE email = 'other@example.com'").get().n, 1);
  assert.match(out.text(), /blocked/);
});

test("block-owner finds the owner from an inbox address, even one that has ended, and names it as the audit target", async () => {
  const db = freshDb();
  const id = seedOwner(db);
  const { run } = runner(db);
  const address = db.prepare("SELECT address FROM inboxes WHERE id = ?").get(`ibx_c${id.slice(5)}`).address;
  const out = capture();
  await blockMain([address.toUpperCase(), "--apply"], { run, log: out.log, now: () => NOW });
  assert.equal(db.prepare("SELECT tier FROM owners WHERE id = ?").get(id).tier, "blocked");
  assert.equal(db.prepare("SELECT target FROM admin_log").get().target, `ibx_c${id.slice(5)}`);
});

test("block-owner says clearly when the owner can't be found, and changes nothing", async () => {
  const db = freshDb();
  db.prepare("INSERT INTO retired_addresses (address) VALUES ('gone1234ab@shellmail.test')").run();
  const { run } = runner(db);
  for (const [target, said] of [
    ["own_zzzzzzzzzzzzzzzz", /no owner with id own_zzzzzzzzzzzzzzzz/i],
    ["nobody1234@shellmail.test", /no inbox with that address/i],
    ["gone1234ab@shellmail.test", /retired/i],
  ]) {
    const out = capture();
    await blockMain([target, "--apply"], { run, log: out.log, now: () => NOW });
    assert.match(out.text(), /owner not found/i, target);
    assert.match(out.text(), said, target);
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM admin_log").get().n, 0);
});

test("block-owner reports an inbox whose owner link was cut after the retention window", async () => {
  const db = freshDb();
  // As migration 0017 (owner-link expiry) leaves a cut inbox: owned by the placeholder owner.
  db.prepare("INSERT INTO owners (id, email, owner_key_hash, tier, created_at) VALUES ('own_detached', 'detached@detached.invalid', 'detached:no-key', 'detached', ?)").run(NOW);
  db.prepare("INSERT INTO inboxes (id, owner_id, address, expires_at, created_at) VALUES ('ibx_dddddddddddddddd', 'own_detached', 'old1234567@shellmail.test', '2026-01-01T00:00:00.000Z', ?)").run(NOW);
  const { run } = runner(db);
  const out = capture();
  await blockMain(["old1234567@shellmail.test", "--apply"], { run, log: out.log, now: () => NOW });
  assert.match(out.text(), /owner not found/i);
  assert.match(out.text(), /retention window/i);
  assert.equal(db.prepare("SELECT tier FROM owners WHERE id = 'own_detached'").get().tier, "detached");
});

test("block-owner refuses input that is neither an owner id nor an address, before touching the database", async () => {
  const { run, calls } = runner(freshDb());
  for (const bad of ["", "own_x", "'; DROP TABLE owners; --", "a@b"]) {
    await assert.rejects(blockMain([bad], { run, log: () => {} }), /owner id .* or an inbox address/);
  }
  await assert.rejects(blockMain(["own_aaaaaaaaaaaaaaaa", "--reason", "x".repeat(200)], { run, log: () => {} }), /--reason/);
  assert.equal(calls.length, 0);
});

test("block-owner on an already blocked owner still revokes anything left", async () => {
  const db = freshDb();
  const id = seedOwner(db, { tier: "blocked" });
  const { run } = runner(db);
  const out = capture();
  await blockMain([id, "--apply"], { run, log: out.log, now: () => NOW });
  assert.match(out.text(), /already blocked/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE owner_id = ? AND revoked_at IS NULL").get(id).n, 0);
});
