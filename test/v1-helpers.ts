// test/v1-helpers.ts
import { env } from "cloudflare:workers";
import { newSecret, sha256Hex, stableId } from "../src/lib/crypto";
import { PLAN_QUOTAS } from "../src/outbound";
import { call, deliver, pass } from "./helpers";

export interface V1Account {
  token: string;
  tokenId: string;
  ownerId: string;
  inboxId: string;
  address: string;
}

// What the migration (scripts/lib/migrate.ts) writes for one v1 address: an owner keyed by the recovery
// email, a Full sm_ token with its plan's quota, and a persistent inbox assigned to it.
export async function migratedAccount(o: { email?: string; local?: string; plan?: "free" | "shell" | "reef" } = {}): Promise<V1Account> {
  const email = o.email ?? "owner@example.com";
  const address = `${o.local ?? "my-agent"}@shellmail.test`;
  const plan = o.plan ?? "free";
  const token = newSecret("sm");
  // An owner with this email may already exist (signed up to v2 first): the migration joins it.
  await env.DB.prepare("INSERT OR IGNORE INTO owners (id, email, owner_key_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(await stableId("own", email), email, `unset:${await stableId("own", email)}`, new Date().toISOString()).run();
  const ownerId = (await env.DB.prepare("SELECT id FROM owners WHERE email = ?").bind(email).first<{ id: string }>())!.id;
  // Migrated owners, new or joined, are opted in to Full tokens.
  await env.DB.prepare("UPDATE owners SET full_tokens_allowed = 1 WHERE id = ?").bind(ownerId).run();
  const tokenId = await stableId("tok", address);
  const inboxId = await stableId("ibx", address);
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB
      .prepare("INSERT INTO tokens (id, owner_id, token_hash, hash_scheme, profile, send_quota_daily, v1_plan, label, created_at) VALUES (?, ?, ?, 'sha256', 'full', ?, ?, ?, ?)")
      .bind(tokenId, ownerId, await sha256Hex(token), PLAN_QUOTAS[plan], plan, address, now),
    env.DB
      .prepare("INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, expires_at, created_at, origin, message_ttl_days) VALUES (?, ?, ?, ?, 1, NULL, ?, 'v1', 7)")
      .bind(inboxId, ownerId, tokenId, address, now),
  ]);
  return { token, tokenId, ownerId, inboxId, address };
}

export const v1 = (method: string, path: string, token: string, body?: unknown, extraEnv?: object) =>
  call(method, path, { token, body, ...(extraEnv && { env: extraEnv as never }) });

// A message from `domain`, authenticated as that domain unless `verified` is false.
export function mailTo(address: string, o: { from?: string; subject?: string; text?: string; html?: string; verified?: boolean } = {}) {
  const from = o.from ?? "no-reply@github.com";
  const domain = from.slice(from.indexOf("@") + 1);
  return deliver({
    from,
    fromName: "Sender",
    to: address,
    subject: o.subject ?? "Your verification code",
    ...(o.html !== undefined ? { html: o.html } : { text: o.text ?? "Your verification code is 482913" }),
    auth: o.verified === false ? `mx.test; dkim=fail header.d=${domain}` : pass(domain),
  });
}

export async function onlyEmailId(): Promise<string> {
  return (await env.DB.prepare("SELECT id FROM messages ORDER BY rowid DESC LIMIT 1").first<{ id: string }>())!.id;
}
