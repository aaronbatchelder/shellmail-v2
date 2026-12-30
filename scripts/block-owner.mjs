#!/usr/bin/env node
// scripts/block-owner.mjs — block an owner after an abuse report, given its owner id or one of its inbox addresses.
//
//   node scripts/block-owner.mjs <own_... | address@domain> [--apply] [--reason "<short note>"] [--remote] [--env staging]
//
// A dry run unless --apply: it finds the owner and says what it would change. Local database unless --remote.
// With --apply, in this order:
//   1. the owner's tier becomes 'blocked'. authenticate() (src/policy.ts) accepts only 'verified' owners and
//      unexpired 'unclaimed' ones, so its owner key and every agent token stop working at once. POST /v2/owners,
//      /v2/owners/recover and the /go sign-in link send it nothing, and /v2/owners/verify and the /go approval
//      refuse it, so it can't sign in, verify again or approve another agent onto the account;
//   2. its agent tokens are revoked;
//   3. its live inboxes end now (kept ones too): no more mail is accepted, and retention purges their mail on its
//      next hourly run;
//   4. its pending sign-in codes and links are deleted, and any start session still pending on it is denied;
//   5. a row is written to the global admin_log (migration 0018), not the owner's audit_log: action
//      admin.owner_blocked, the owner's id, target the inbox looked up (if any). Retention never deletes it and the
//      owner never sees it, so its own audit_retention_days can't shorten the record.
// Each step is safe to run again, so a run cut short is finished by running it again.
//
// An address is looked up among inboxes still linked to their owner. One past the owner-link retention window has
// been cut from its owner, and one whose unclaimed owner was removed is only a retired address: both are
// reported as "owner not found", and nothing changes.
import { pathToFileURL } from "node:url";
import { commonFlags, rowsOf, sqlString, where, wranglerRunner } from "./lib/d1.mjs";

const OWNER_ID = /^own_[a-z2-7]{16}$/;
const ADDRESS = /^[a-z0-9._+-]{1,64}@(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const REASON = /^[\w .,:#/-]{1,80}$/;
// The placeholder owner that cut inboxes point at (migration 0017 on the owner-link-expiry branch).
const DETACHED = "own_detached";
const BLOCKABLE = ["verified", "unclaimed", "blocked"];

function parse(argv) {
  const { flags, rest } = commonFlags(argv);
  let reason = null;
  const targets = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--reason") reason = rest[++i] ?? "";
    else targets.push(rest[i]);
  }
  const target = String(targets[0] ?? "").trim().toLowerCase();
  if (targets.length !== 1 || !(OWNER_ID.test(target) || ADDRESS.test(target))) {
    throw new Error("Usage: block-owner.mjs <target> [--apply] [--reason ...] [--remote] [--env staging]: the target is an owner id (own_ and 16 letters) or an inbox address.");
  }
  if (reason !== null && !REASON.test(reason)) throw new Error("--reason must be 1 to 80 plain characters (letters, digits, spaces and . , : # / -), with no personal data.");
  return { flags, target, reason };
}

// The owner an address belongs to, or why there is none.
function findByAddress(exec, address) {
  const row = rowsOf(
    exec(`SELECT i.id AS inbox_id, i.owner_id, o.tier FROM inboxes i LEFT JOIN owners o ON o.id = i.owner_id WHERE i.address = ${sqlString(address)}`),
  )[0];
  if (row) {
    if (row.owner_id === DETACHED || row.tier === "detached") {
      return { missing: "the inbox is past the owner-link retention window, so which owner made it is no longer kept." };
    }
    if (!row.tier) return { missing: `the inbox points at owner ${row.owner_id}, which no longer exists.` };
    return { ownerId: row.owner_id, inboxId: row.inbox_id };
  }
  const retired = rowsOf(exec(`SELECT 1 AS n FROM retired_addresses WHERE address = ${sqlString(address)}`))[0];
  return {
    missing: retired
      ? "the address is retired: its owner was never approved, and was removed with its inboxes."
      : "no inbox with that address exists on this database.",
  };
}

function ownerSummary(exec, ownerId, now) {
  const id = sqlString(ownerId);
  return rowsOf(
    exec(
      `SELECT o.id, o.tier, o.created_at, o.blocked_at, ` +
        `(SELECT COUNT(*) FROM tokens WHERE owner_id = o.id AND revoked_at IS NULL) AS live_tokens, ` +
        `(SELECT COUNT(*) FROM inboxes WHERE owner_id = o.id AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ${sqlString(now)})) AS live_inboxes, ` +
        `(SELECT COUNT(*) FROM start_sessions WHERE owner_id = o.id AND status = 'pending') AS pending_sessions ` +
        `FROM owners o WHERE o.id = ${id}`,
    ),
  )[0];
}

export function blockSql(ownerId, now, { target, tokens, inboxes, reason }) {
  const id = sqlString(ownerId);
  const at = sqlString(now);
  const detail = { via: "scripts/block-owner.mjs", tokens_revoked: tokens, inboxes_ended: inboxes, ...(reason ? { reason } : {}) };
  return [
    `UPDATE owners SET tier = 'blocked', blocked_at = COALESCE(blocked_at, ${at}), unclaimed_expires_at = NULL WHERE id = ${id} AND tier IN ('verified', 'unclaimed', 'blocked')`,
    `UPDATE tokens SET revoked_at = ${at} WHERE owner_id = ${id} AND revoked_at IS NULL`,
    `UPDATE inboxes SET expires_at = ${at} WHERE owner_id = ${id} AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ${at})`,
    `DELETE FROM owner_codes WHERE email = (SELECT email FROM owners WHERE id = ${id}) OR session_id IN (SELECT id FROM start_sessions WHERE owner_id = ${id})`,
    `UPDATE start_sessions SET status = 'denied' WHERE owner_id = ${id} AND status = 'pending'`,
    `INSERT INTO admin_log (ts, action, owner_id, target, detail_json) VALUES (${at}, 'admin.owner_blocked', ${id}, ${sqlString(target)}, ${sqlString(JSON.stringify(detail))})`,
  ];
}

export async function main(argv, { run, log = console.log, now = () => new Date().toISOString() } = {}) {
  const { flags, target, reason } = parse(argv);
  const exec = run ?? wranglerRunner(flags);
  const at = now();
  log(`Looking up ${target} in ${where(flags)}.`);

  let ownerId = target;
  let inboxId = null;
  if (!OWNER_ID.test(target)) {
    const found = findByAddress(exec, target);
    if (found.missing) {
      log(`Owner not found: ${found.missing} Nothing changed.`);
      return { blocked: false };
    }
    ({ ownerId, inboxId } = found);
    log(`The inbox ${inboxId} belongs to owner ${ownerId}.`);
  }

  const o = ownerSummary(exec, ownerId, at);
  if (!o || ownerId === DETACHED) {
    log(`Owner not found: no owner with id ${ownerId}. Nothing changed.`);
    return { blocked: false };
  }
  if (!BLOCKABLE.includes(o.tier)) {
    log(`Owner ${ownerId} has tier ${o.tier}, which this script does not block. Nothing changed.`);
    return { blocked: false };
  }
  log(`Owner ${o.id}: tier ${o.tier}${o.tier === "blocked" ? ` (already blocked since ${o.blocked_at})` : ""}, created ${o.created_at}`);
  log(`  live tokens: ${o.live_tokens}`);
  log(`  live inboxes: ${o.live_inboxes}`);
  log(`  pending start sessions: ${o.pending_sessions}`);

  const statements = blockSql(ownerId, at, { target: inboxId, tokens: Number(o.live_tokens), inboxes: Number(o.live_inboxes), reason });
  if (!flags.apply) {
    log(`Dry run. With --apply this blocks the owner, revokes ${o.live_tokens} token(s), ends ${o.live_inboxes} inbox(es) and writes an admin log row:`);
    for (const s of statements) log(`  ${s};`);
    return { blocked: false };
  }
  exec(statements.join(";\n"));
  const after = ownerSummary(exec, ownerId, at);
  log(`Done: owner ${ownerId} is ${after.tier}; live tokens ${after.live_tokens}, live inboxes ${after.live_inboxes}. Retention purges the ended inboxes' mail on its next run.`);
  return { blocked: after.tier === "blocked" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
