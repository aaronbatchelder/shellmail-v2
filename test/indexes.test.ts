// test/indexes.test.ts
// The lookups the v1 adapter, retention and the migration make often use an index, not a table scan.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const plan = async (sql: string, ...binds: unknown[]) =>
  (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail).join("\n");

describe("indexes", () => {
  it("finds a tombstone by kind and ref", async () => {
    expect(await plan("SELECT 1 FROM v1_deletions WHERE kind = ? AND ref = ?", "mail", "x")).toMatch(/USING (COVERING )?INDEX idx_v1_deletions_ref/);
  });

  it("finds a thread's sent mail", async () => {
    expect(await plan("SELECT id FROM sent_messages WHERE inbox_id = ? AND thread_id = ?", "i", "t")).toMatch(/USING INDEX idx_sent_thread/);
  });

  it("expires messages per inbox by received time", async () => {
    const sql =
      "SELECT m.id FROM inboxes i JOIN messages m ON m.inbox_id = i.id WHERE i.message_ttl_days IS NOT NULL AND i.deleted_at IS NULL " +
      "AND m.received_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || i.message_ttl_days || ' days') LIMIT ?";
    const p = await plan(sql, 100);
    expect(p).toMatch(/SEARCH i USING INDEX idx_inboxes_ttl/);
    expect(p).toMatch(/SEARCH m USING (COVERING )?INDEX idx_messages_inbox \(inbox_id=\? AND received_at<\?\)/);
  });
});
