// src/audit.ts
import { nowIso } from "./lib/time";

export interface AuditEntry {
  ownerId?: string | null;
  tokenId?: string | null;
  action: string;
  target?: string | null;
  result: string;
  detail?: Record<string, unknown>;
}

// Insert only. There is deliberately no update or delete function here; retention lives in src/retention.ts.
export async function audit(db: D1Database, e: AuditEntry): Promise<void> {
  // Never throws: the action has already happened, so a failed write must not turn it into a failed request.
  try {
    await db
      .prepare("INSERT INTO audit_log (ts, owner_id, token_id, action, target, result, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(nowIso(), e.ownerId ?? null, e.tokenId ?? null, e.action, e.target ?? null, e.result, e.detail ? JSON.stringify(e.detail) : null)
      .run();
  } catch (err) {
    console.error("audit_write_failed", JSON.stringify(e), err);
  }
}
