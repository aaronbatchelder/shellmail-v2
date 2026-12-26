// scripts/export-back.mjs
// Rollback helper. Reads a local copy of v2's database and the R2 objects of post-cutover mail, and writes
// SQL for v1's database. Never connects to anything; the owner reviews and applies the output.
//
//   1. List the R2 objects to fetch (prints a shell script of `wrangler r2 object get` commands):
//      node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> --print-fetch r2-objects
//   2. Build the SQL:
//      node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> \
//        --raw-dir r2-objects --mapping v1-mapping.json --out export-back.sql
//    It also writes export-back.sql.must-recover (mode 0600): the addresses whose v1 token the SQL disables,
//    because v2 had revoked, replaced, lowered or suspended it. Their users recover in v1 after the rollback.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { EXPORT_QUERIES, buildExportBack, v1TokenPairs } from "./lib/export-back.ts";
import { checkMapping } from "./lib/v1-rows.ts";

const { values: a } = parseArgs({
  options: {
    v2: { type: "string" }, since: { type: "string" }, "raw-dir": { type: "string" }, mapping: { type: "string" },
    out: { type: "string" }, "print-fetch": { type: "string" }, bucket: { type: "string", default: "shellmail-v2-mail" },
  },
});
if (!a.v2 || !a.since || Number.isNaN(Date.parse(a.since))) throw new Error("--v2 and an ISO --since (the cutover time) are required");
const since = new Date(a.since).toISOString();
const db = new DatabaseSync(a.v2, { readOnly: true });
const mail = db.prepare(EXPORT_QUERIES.mail).all(since);

if (a["print-fetch"]) {
  const dir = a["print-fetch"];
  console.log(`#!/bin/sh\nset -e\nmkdir -p ${dir}`);
  for (const m of mail) if (m.r2_key) console.log(`npx wrangler r2 object get '${a.bucket}/${m.r2_key}' --remote --file '${join(dir, m.r2_key.replaceAll("/", "_"))}'`);
  process.exit(0);
}
if (!a["raw-dir"] || !a.mapping || !a.out) throw new Error("--raw-dir, --mapping and --out are required");
const mapping = checkMapping(JSON.parse(readFileSync(a.mapping, "utf8")));
if (!mapping.export_back?.mail_insert) throw new Error("mapping.export_back.mail_insert is required");

const withRaw = mail.map((m) => {
  const file = m.r2_key ? join(a["raw-dir"], m.r2_key.replaceAll("/", "_")) : null;
  const raw = file && existsSync(file) ? new Uint8Array(readFileSync(file)).buffer : null;
  return { ...m, raw };
});
const pairs = await v1TokenPairs(db.prepare(EXPORT_QUERIES.v1_addresses).all().map((r) => r.address));
const { sql, mustRecover, report } = await buildExportBack(
  {
    mail: withRaw, sent: db.prepare(EXPORT_QUERIES.sent).all(since), deletions: db.prepare(EXPORT_QUERIES.deletions).all(since),
    tokens: db.prepare(EXPORT_QUERIES.v1_tokens).all(pairs),
  },
  mapping.export_back,
);
writeFileSync(a.out, sql.join("\n") + "\n", { mode: 0o600 });
writeFileSync(`${a.out}.must-recover`, mustRecover.join("\n") + (mustRecover.length ? "\n" : ""), { mode: 0o600 });
// Counts only on stdout: the addresses stay in the 0600 file.
console.log(JSON.stringify({ ...report, ...db.prepare(EXPORT_QUERIES.lost).get(since, since, since), statements: sql.length, out: a.out, must_recover: mustRecover.length }, null, 2));
