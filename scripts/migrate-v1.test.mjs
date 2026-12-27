// node --test scripts/*.test.mjs (not run by vitest)
// The CLI end to end: an invented v1 database in a temp dir, never a real one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "migrate-v1-"));
const source = join(dir, "v1.sqlite");
const v1 = new DatabaseSync(source);
v1.exec(`
  CREATE TABLE addrs (addr TEXT, token TEXT, recovery TEXT, plan TEXT, created INTEGER);
  INSERT INTO addrs VALUES ('alpha@shellmail.ai', 'sm_alpha0000000000000000000000001', 'owner@example.com', 'free', 1767225600);
  CREATE TABLE held (local TEXT);
  INSERT INTO held VALUES ('was-alpha2');
  CREATE TABLE mail (id TEXT, addr TEXT, subj TEXT, body TEXT, received TEXT);
  INSERT INTO mail VALUES ('m1', 'alpha@shellmail.ai', 'Secret subject', 'Your code is 482913', '${new Date().toISOString()}');
`);
v1.close();
const mapping = join(dir, "mapping.json");
writeFileSync(mapping, JSON.stringify({
  token_format: "plaintext",
  queries: {
    addresses: "SELECT addr AS address, token, recovery AS recovery_email, plan, created AS created_at, 1 AS recovery_verified FROM addrs",
    held_names: "SELECT local FROM held",
    mail: "SELECT id, addr AS address, 'x@github.com' AS from_addr, NULL AS from_name, subj AS subject, body AS body_text, NULL AS body_html, received AS received_at, 0 AS is_read, 0 AS is_archived, NULL AS otp_code, NULL AS otp_link, '<m1@github.com>' AS message_id, NULL AS in_reply_to FROM mail",
  },
}));

const run = (...args) => {
  const out = join(dir, `out-${Math.random().toString(36).slice(2)}.sql`);
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/migrate-v1.mjs", "--source", source, "--mapping", mapping, "--out", out, ...args], {
    encoding: "utf8", env: { ...process.env, MIGRATE_REDACT_KEY: "cli-test-redaction-key-0123456789abcdef" },
  });
  return { ...r, out };
};

test("refuses real data for any domain but shellmail.ai, and redaction for shellmail.ai", () => {
  const staging = run("--domain", "v2test.shellmail.ai");
  assert.notEqual(staging.status, 0);
  assert.match(staging.stderr, /add --redact/);
  const prod = run("--domain", "shellmail.ai", "--redact");
  assert.notEqual(prod.status, 0);
  assert.match(prod.stderr, /--redact is for staging/);
});

test("a redacted staging build carries none of the data, and writes 0600 files with a pre-check", () => {
  const r = run("--domain", "v2test.shellmail.ai", "--redact");
  assert.equal(r.status, 0, r.stderr);
  const sql = readFileSync(r.out, "utf8");
  for (const secret of ["alpha", "owner@example.com", "Secret subject", "482913", "m1@github.com", "github.com", "was-alpha2"]) assert.ok(!sql.includes(secret), secret);
  assert.equal(statSync(r.out).mode & 0o777, 0o600);
  assert.equal(statSync(`${r.out}.precheck.sql`).mode & 0o777, 0o600);
  assert.match(readFileSync(`${r.out}.precheck.sql`, "utf8"), /^SELECT 'address_conflicts_1'/m);
  // stdout is counts only.
  const report = JSON.parse(r.stdout);
  assert.equal(report.addresses, 1);
  assert.ok(!r.stdout.includes("alpha") && !r.stdout.includes("example.com"));
});

test("--names-only writes only the reserved names, live and held", () => {
  const r = run("--domain", "shellmail.ai", "--names-only");
  assert.equal(r.status, 0, r.stderr);
  const lines = readFileSync(r.out, "utf8").trim().split("\n");
  assert.deepEqual(lines, [
    "INSERT OR IGNORE INTO v1_reserved_names (local, reason) VALUES ('alpha', 'v1_live');",
    "INSERT OR IGNORE INTO v1_reserved_names (local, reason) VALUES ('was-alpha2', 'v1_held');",
  ]);
});

test("a redacted build needs MIGRATE_REDACT_KEY", () => {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/migrate-v1.mjs", "--source", source, "--mapping", mapping, "--out", join(dir, "nokey.sql"), "--domain", "v2test.shellmail.ai", "--redact"], {
    encoding: "utf8", env: { ...process.env, MIGRATE_REDACT_KEY: "" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /MIGRATE_REDACT_KEY/);
});

test("--names-only is for production only: staging's names come from its redacted import (user-N)", () => {
  const r = run("--domain", "v2test.shellmail.ai", "--redact", "--names-only");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--names-only is for shellmail\.ai/);
});

test("a staging build with --test-address keeps that one address and prints its token once on stderr", () => {
  const r = run("--domain", "v2test.shellmail.ai", "--redact", "--test-address", "contract-test", "--test-owner", "tester@example.com");
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(r.out, "utf8"), /'contract-test@v2test\.shellmail\.ai'/);
  assert.match(r.stderr, /test address token \(shown once\): sm_/);
  assert.ok(!r.stdout.includes("sm_"));
});
