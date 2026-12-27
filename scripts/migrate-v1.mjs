// scripts/migrate-v1.mjs
// Reads a local copy of v1's database (a SQLite file made from `wrangler d1 export`) and writes the SQL that
// loads it into v2. Never connects to anything: an operator applies the output with `wrangler d1 execute`.
//
//   node --experimental-strip-types --no-warnings scripts/migrate-v1.mjs \
//     --source v1-copy.sqlite --mapping v1-mapping.json --domain v2test.shellmail.ai --out v2-import.sql \
//     [--redact] [--mail-days 7] [--names-only] [--reserved-email-domains a.com,b.com] [--try-domain <TRY_DOMAIN>]
//     [--test-address contract-test --test-owner you@example.com]
//
// Real data goes to production only: a build for any other --domain must be --redact, and a --redact build
// for shellmail.ai is refused. --redact reads its key from MIGRATE_REDACT_KEY (at least 32 characters; keep
// it for the staging delta run, which must use the same one). --names-only (production only) writes just the v1_reserved_names rows, loaded
// before cutover.
// Besides --out it writes <out>.precheck.sql: read-only counts that must all be 0 before the import is applied.
// Prints a report of counts only. The output file holds token hashes and (unless --redact) mail: it is
// written readable by its owner only, and must be deleted after use (docs/cutover-runbook.md).
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { newSecret } from "../src/lib/crypto.ts";
import { buildImport } from "./lib/migrate.ts";
import { render } from "./lib/sql.ts";
import { checkMapping } from "./lib/v1-rows.ts";

const { values: a } = parseArgs({
  options: {
    source: { type: "string" }, mapping: { type: "string" }, domain: { type: "string" }, out: { type: "string" },
    redact: { type: "boolean", default: false }, "mail-days": { type: "string", default: "7" },
    "names-only": { type: "boolean", default: false }, "reserved-email-domains": { type: "string" }, "try-domain": { type: "string" },
    "test-address": { type: "string" }, "test-owner": { type: "string" },
  },
});
for (const k of ["source", "mapping", "domain", "out"]) if (!a[k]) throw new Error(`--${k} is required`);
const PRODUCTION_DOMAIN = "shellmail.ai";
if (a.domain === PRODUCTION_DOMAIN && a.redact) throw new Error("--redact is for staging; production keeps the data");
if (a.domain !== PRODUCTION_DOMAIN && !a.redact) throw new Error(`real v1 data goes to ${PRODUCTION_DOMAIN} only: add --redact for --domain ${a.domain}`);
const redactKey = process.env.MIGRATE_REDACT_KEY;
if (a.redact && (redactKey ?? "").length < 32) throw new Error("--redact needs MIGRATE_REDACT_KEY (at least 32 characters, for example: openssl rand -hex 32)");
if (a["names-only"] && a["test-address"]) throw new Error("--test-address makes no sense with --names-only");
// Staging holds the redacted stand-in names (u-...), reserved by its own import; real v1 names never go there.
if (a["names-only"] && a.domain !== PRODUCTION_DOMAIN) throw new Error(`--names-only is for ${PRODUCTION_DOMAIN}: a staging import reserves its own redacted names`);

const mapping = checkMapping(JSON.parse((await import("node:fs")).readFileSync(a.mapping, "utf8")));
const db = new DatabaseSync(a.source, { readOnly: true });
const rows = (q) => (q ? db.prepare(q).all() : []);
const names = a["names-only"];
const input = {
  addresses: rows(mapping.queries.addresses), held_names: rows(mapping.queries.held_names),
  mail: names ? [] : rows(mapping.queries.mail), sent: names ? [] : rows(mapping.queries.sent), webhooks: names ? [] : rows(mapping.queries.webhooks),
};

// A synthetic address to run the contract tests with, so no real user's token is ever needed.
let testToken = null;
if (a["test-address"]) {
  if (!a["test-owner"]) throw new Error("--test-owner is required with --test-address");
  testToken = newSecret("sm");
  const { sha256Hex } = await import("../src/lib/crypto.ts");
  input.addresses.push({
    address: `${a["test-address"]}@${a.domain}`,
    token: mapping.token_format === "plaintext" ? testToken : await sha256Hex(testToken),
    recovery_email: a["test-owner"], plan: "reef", created_at: new Date().toISOString(), recovery_verified: 1, synthetic: true,
  });
}

const { statements, precheck, report } = await buildImport(input, mapping, {
  domain: a.domain, now: new Date().toISOString(), mailDays: Number(a["mail-days"]), redact: a.redact, redactKey: a.redact ? redactKey : undefined,
  namesOnly: names, reservedEmailDomains: a["reserved-email-domains"], tryDomain: a["try-domain"],
});
writeFileSync(a.out, statements.map(render).join("\n") + "\n", { mode: 0o600 });
const precheckOut = `${a.out}.precheck.sql`;
if (!names) writeFileSync(precheckOut, precheck.map(render).join("\n") + "\n", { mode: 0o600 });
console.log(JSON.stringify({ ...report, statements: statements.length, out: a.out, ...(!names && { precheck: precheckOut }) }, null, 2));
// stderr, once: the operator copies it into the contract runner and nowhere else.
if (testToken) console.error(`test address token (shown once): ${testToken}`);
