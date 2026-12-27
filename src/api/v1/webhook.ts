// src/api/v1/webhook.ts
// PUT, GET and DELETE /api/webhook: the Full token's own v1 webhook. Shapes: v1's openapi.json.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { randomString, stableId } from "../../lib/crypto";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { nowIso } from "../../lib/time";
import { webhookUrlProblem } from "../../webhooks";
import { mailboxOf } from "./mailbox";

// A secret the caller chooses (v1 allows one): printable ASCII, 16 to 256 characters.
const SECRET = /^[\x21-\x7e]{16,256}$/;

export async function putWebhook(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const body = await readBody(c);
  const problem = webhookUrlProblem(body.url, c.env.DOMAIN, [c.env.TRY_DOMAIN]);
  if (problem) throw new ApiError(400, "invalid_url", `url ${problem}.`, 'Send {"url": "https://your-server.example/webhook"}.', { field: "url" });
  if (body.secret !== undefined && (typeof body.secret !== "string" || !SECRET.test(body.secret))) {
    throw new ApiError(400, "invalid_secret", "secret must be 16 to 256 printable characters.", "Leave secret out to get a generated one.", { field: "secret" });
  }
  const url = body.url as string;
  const secret = (body.secret as string | undefined) ?? `whsec_${randomString(32)}`;
  const now = nowIso();
  // One per address, under the id the migration uses for it, so a delta run of the migration sees this change
  // (v2_changed_at) and leaves it alone.
  await c.env.DB
    .prepare(
      "INSERT INTO webhooks (id, owner_id, token_id, url, secret, format, created_at, v2_changed_at) VALUES (?1, ?2, ?3, ?4, ?5, 'v1', ?6, ?6) " +
        "ON CONFLICT(id) DO UPDATE SET token_id = excluded.token_id, url = excluded.url, secret = excluded.secret, v2_changed_at = excluded.v2_changed_at",
    )
    .bind(await stableId("whk", box.address), box.ownerId, box.tokenId, url, secret, now)
    .run();
  return c.json({ ok: true, url, secret });
}

export async function getWebhook(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const row = await c.env.DB.prepare("SELECT url, created_at FROM webhooks WHERE token_id = ? AND format = 'v1'").bind(box.tokenId).first<{ url: string; created_at: string }>();
  // Every webhook has a secret (v2 always signs); the secret itself is shown only by PUT.
  return c.json(row ? { configured: true, url: row.url, has_secret: true } : { configured: false, url: null, has_secret: false });
}

export async function deleteWebhook(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const now = nowIso();
  const [res] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM webhooks WHERE token_id = ? AND format = 'v1'").bind(box.tokenId),
    // So neither the migration's delta run nor a rollback brings it back.
    ...(box.origin === "v1" ? [c.env.DB.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('webhook', ?, ?)").bind(box.address, now)] : []),
  ]);
  return c.json({ ok: true, deleted: res!.meta.changes > 0 });
}
