// node --test scripts/*.test.mjs (not run by vitest)
// The rollback CLI end to end over an invented v2 database.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "export-back-"));
const v2 = join(dir, "v2.sqlite");
const db = new DatabaseSync(v2);
for (const f of readdirSync("migrations").sort()) db.exec(readFileSync(join("migrations", f), "utf8"));
// The migration's ids: stableId("tok", address). Computed by the CLI's own helper.
const { stableId } = await import("../src/lib/crypto.ts");
const CUT = "2026-12-28T00:00:00.000Z";
db.prepare("INSERT INTO owners (id, email, owner_key_hash, created_at) VALUES ('own_1', 'o@example.com', 'unset:own_1', ?)").run(CUT);
for (const [local, revoked] of [["kept", null], ["recovered", "2026-12-29T00:00:00.000Z"]]) {
  const address = `${local}@shellmail.ai`;
  const tok = await stableId("tok", address);
  db.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at, revoked_at) VALUES (?, 'own_1', ?, 'full', ?, ?)").run(tok, `h-${local}`, CUT, revoked);
  db.prepare("INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, created_at, origin) VALUES (?, 'own_1', ?, ?, 1, ?, 'v1')").run(`ibx_${local}`, tok, address, CUT);
}
// A deletion v2 recorded before the cutover time (during the delta window): exported all the same.
db.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('mail', 'v1-mail-9', '2026-12-27T12:00:00.000Z')").run();
db.close();
const mapping = join(dir, "mapping.json");
writeFileSync(mapping, JSON.stringify({
  token_format: "sha256_hex",
  queries: { addresses: "SELECT 1" },
  export_back: { mail_insert: "INSERT INTO mail VALUES (:id, :address)", disable_token: "UPDATE addrs SET token = 'off' WHERE addr = :address", delete_mail: "DELETE FROM mail WHERE id = :v1_id" },
}));
const raw = join(dir, "raw");
mkdirSync(raw);

const run = (...args) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/export-back.mjs", "--v2", v2, "--since", CUT, ...args], { encoding: "utf8" });

test("disables the v1 tokens v2 replaced, lists them in a 0600 file, and prints counts only", () => {
  const out = join(dir, "export.sql");
  const r = run("--raw-dir", raw, "--mapping", mapping, "--out", out);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readFileSync(out, "utf8").trim().split("\n"), [
    "UPDATE addrs SET token = 'off' WHERE addr = 'recovered@shellmail.ai';",
    "DELETE FROM mail WHERE id = 'v1-mail-9';",
  ]);
  assert.equal(readFileSync(`${out}.must-recover`, "utf8"), "recovered@shellmail.ai\n");
  assert.equal(statSync(`${out}.must-recover`).mode & 0o777, 0o600);
  const report = JSON.parse(r.stdout);
  assert.equal(report.tokens_disabled, 1);
  assert.equal(report.must_recover, 1);
  assert.ok(!r.stdout.includes("@shellmail.ai\""), "no address on stdout");
});

test("refuses to run without a disable_token template when there is a token to disable", () => {
  const m2 = join(dir, "m2.json");
  writeFileSync(m2, JSON.stringify({ token_format: "sha256_hex", queries: { addresses: "SELECT 1" }, export_back: { mail_insert: "SELECT :id" } }));
  const r = run("--raw-dir", raw, "--mapping", m2, "--out", join(dir, "x.sql"));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /disable_token is required/);
});
