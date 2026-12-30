// scripts/lib/d1.mjs — what the admin scripts share: talking to D1 through `wrangler d1 execute`, and quoting.
// Local by default (wrangler's local copy, as `wrangler dev` uses); --remote talks to the real database and
// needs `wrangler login`. --env staging picks the staging database and Worker config.
import { execFileSync } from "node:child_process";

export const DATABASES = { production: "shellmail-v2", staging: "shellmail-v2-staging" };

// The common flags: --remote, --env <production|staging>, --apply. Returns them and the remaining arguments.
export function commonFlags(argv) {
  const rest = [];
  const flags = { remote: false, env: "production", apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--remote") flags.remote = true;
    else if (a === "--local") flags.remote = false;
    else if (a === "--apply") flags.apply = true;
    else if (a === "--env") flags.env = argv[++i];
    else rest.push(a);
  }
  if (!Object.hasOwn(DATABASES, flags.env)) throw new Error(`Unknown --env ${flags.env}: use production or staging.`);
  return { flags, rest };
}

export function d1Args(sql, { remote, env }) {
  const args = ["wrangler", "d1", "execute", DATABASES[env], remote ? "--remote" : "--local", "--json", "--command", sql];
  if (env === "staging") args.push("--env", "staging");
  return args;
}

// Runs SQL with wrangler and returns its --json output: one result set ({results: [...]}) per statement.
export function wranglerRunner(target) {
  return (sql) => JSON.parse(execFileSync("npx", d1Args(sql, target), { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
}

// A SQLite string literal. Every value the scripts put in SQL is also checked against a strict pattern first.
export const sqlString = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);

// The rows of the first statement's result.
export const rowsOf = (out) => out?.[0]?.results ?? [];

export const where = (flags) => `${flags.remote ? "REMOTE" : "local"} ${DATABASES[flags.env]}`;
