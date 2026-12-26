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

// env.DB and env.MAIL that count D1 calls (a batch is one), rows read where D1 reports them, and R2 gets.
export function countingEnv() {
  const n = { d1Calls: 0, rowsRead: 0, r2Gets: 0 };
  const real = new WeakMap<object, D1PreparedStatement>();
  const note = (r: unknown) => {
    const meta = (r as { meta?: { rows_read?: number } } | null)?.meta;
    if (meta?.rows_read) n.rowsRead += meta.rows_read;
    return r;
  };
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const p = {
      bind: (...a: unknown[]) => wrap(s.bind(...a)),
      first: (...a: [string?]) => (n.d1Calls++, s.first(...(a as []))),
      all: () => (n.d1Calls++, s.all().then(note)),
      run: () => (n.d1Calls++, s.run().then(note)),
      raw: (...a: unknown[]) => (n.d1Calls++, (s.raw as (...x: unknown[]) => unknown)(...a)),
    } as unknown as D1PreparedStatement;
    real.set(p, s);
    return p;
  };
  const DB = {
    prepare: (sql: string) => wrap(env.DB.prepare(sql)),
    batch: async (stmts: D1PreparedStatement[]) => {
      n.d1Calls++;
      const rs = await env.DB.batch(stmts.map((s) => real.get(s) ?? s));
      rs.forEach(note);
      return rs;
    },
    exec: (q: string) => (n.d1Calls++, env.DB.exec(q)),
  } as unknown as D1Database;
  const MAIL = new Proxy(env.MAIL, {
    get(t, k) {
      if (k === "get") return (...a: unknown[]) => (n.r2Gets++, (t.get as (...x: unknown[]) => unknown).apply(t, a));
      const v = (t as unknown as Record<string | symbol, unknown>)[k];
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { env: { DB, MAIL }, n };
}
