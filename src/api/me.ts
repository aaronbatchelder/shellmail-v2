// src/api/me.ts
// GET /v2/me: what this agent token is, and the tools a client should offer for it. Clients (MCP tools/list,
// CLI help) use this instead of guessing from the token's prefix.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { agentOf } from "./inboxes";
import { nowIso } from "../lib/time";
import { toolsFor, type Profile } from "../policy";

export async function me(c: Context<AppEnv>) {
  const p = agentOf(c);
  const [token, box] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT profile, reader_mode, send_quota_daily, label FROM tokens WHERE id = ?").bind(p.tokenId),
    c.env.DB
      .prepare("SELECT address FROM inboxes WHERE assigned_token = ? AND keep = 1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
      .bind(p.tokenId, nowIso()),
  ]);
  const t = token!.results[0] as { profile: Profile; reader_mode: string; send_quota_daily: number | null; label: string | null };
  const address = (box!.results[0] as { address: string } | undefined)?.address ?? null;
  return c.json({
    token_id: p.tokenId,
    label: t.label,
    profile: t.profile,
    reader_mode: t.reader_mode,
    // The address the v1 paths act on (Full tokens only).
    v1_address: t.profile === "full" ? address : null,
    send_quota_daily: t.profile === "full" ? t.send_quota_daily : null,
    tools: toolsFor(t.profile, t.profile === "full" && address !== null),
  });
}
