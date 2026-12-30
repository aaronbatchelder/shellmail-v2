#!/usr/bin/env node
// scripts/site-optout.mjs — add, remove or list manual site opt-outs (table site_optouts, migration 0018), for a site
// that asked by email rather than through its well-known file (src/optout.ts). POST /v2/inboxes refuses an
// opted-out site with 403 site_opted_out; inboxes created before keep working until they end.
//
//   node scripts/site-optout.mjs add <domain> [--apply] [--remote] [--env staging]
//   node scripts/site-optout.mjs remove <domain> [--apply] [--remote] [--env staging]
//   node scripts/site-optout.mjs list [--remote] [--env staging]
//
// A dry run unless --apply: it shows the current row and the SQL it would run. Local database unless --remote.
// The domain is cut to its registrable domain (login.acme.com and https://www.acme.com/x are acme.com), the
// same rule as src/lib/domains.ts baseDomain(). remove deletes either kind of opt-out, well_known included.
import { pathToFileURL } from "node:url";
import { getDomain, getPublicSuffix } from "tldts";
import { commonFlags, rowsOf, sqlString, where, wranglerRunner } from "./lib/d1.mjs";

// The same as src/lib/domains.ts and src/optout.ts, which a plain .mjs can't import.
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
const SPECIAL_USE_TLDS = ["invalid", "test", "example", "localhost", "local", "onion", "internal", "arpa"];
const PSL = { allowPrivateDomains: true };

export function siteOf(input) {
  const s = String(input ?? "").trim();
  if (!s || s.length > 300) return null;
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if (u.port || u.username || u.password || (u.protocol !== "https:" && u.protocol !== "http:")) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!HOST_RE.test(host) || SPECIAL_USE_TLDS.includes(host.slice(host.lastIndexOf(".") + 1))) return null;
  const site = getDomain(host, PSL);
  return site && getPublicSuffix(host, PSL) !== host ? site : null;
}

export async function main(argv, { run, log = console.log, now = () => new Date().toISOString() } = {}) {
  const { flags, rest } = commonFlags(argv);
  const [action, domain] = rest;
  if (!["add", "remove", "list"].includes(action)) throw new Error("Usage: site-optout.mjs add|remove|list [domain] [--apply] [--remote] [--env staging]: the action is add, remove or list.");
  const exec = run ?? wranglerRunner(flags);

  if (action === "list") {
    const rows = rowsOf(exec("SELECT site, source, created_at FROM site_optouts ORDER BY site"));
    log(`Site opt-outs in ${where(flags)}: ${rows.length}`);
    for (const r of rows) log(`  ${r.site}  ${r.source}  ${r.created_at}`);
    return;
  }

  const site = siteOf(domain);
  if (!site) throw new Error(`${JSON.stringify(domain ?? "")} is not a registrable domain (like acme.com): no IPs, local names, ports or bare suffixes.`);
  const current = rowsOf(exec(`SELECT site, source, created_at FROM site_optouts WHERE site = ${sqlString(site)}`))[0];
  log(`${site} in ${where(flags)}: ${current ? `opted out (${current.source}, since ${current.created_at})` : "not opted out"}`);
  const sql =
    action === "add"
      ? `INSERT INTO site_optouts (site, source, created_at) VALUES (${sqlString(site)}, 'manual', ${sqlString(now())}) ON CONFLICT (site) DO NOTHING`
      : `DELETE FROM site_optouts WHERE site = ${sqlString(site)}`;
  if ((action === "add" && current) || (action === "remove" && !current)) {
    log("Nothing to do.");
    return;
  }
  if (!flags.apply) {
    log(`Dry run. Would run:\n  ${sql}\nAdd --apply to do it.`);
    return;
  }
  exec(sql);
  log(action === "add" ? `Added: ShellMail now refuses new inboxes for ${site}.` : `Removed: ${site} can get ShellMail inboxes again.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
