// src/api/code-metrics.ts
// Records how each wait_for_code call ended (src/metrics.ts). Reads only the status, the error code and,
// for a 200, whether a code was returned and when the mail arrived. Every lookup runs after the response
// (waitUntil), so none delays or changes it.
import type { Context, Handler } from "hono";
import type { AppEnv } from "./app";
import { CLIENT_HEADER, clientOf } from "../client";
import { ApiError } from "../lib/errors";
import { clock } from "../lib/http";
import { LATENCY_BUCKETS, WAIT_BUCKETS, bucket, isSynthetic, metricsEnabled, track, type Dims } from "../metrics";

type Outcome = Dims<"wait_for_code">["outcome"];

const ERROR_OUTCOMES: Partial<Record<string, Outcome>> = {
  ignored_other_domain: "ignored_other_domain",
  ignored_unverified: "ignored_unverified",
  no_code_found: "no_code_found",
  timeout: "timeout",
};

// Mail wait_for_code skips because it could not be read ('unparsed' also matches html_unparsed).
const HAS_UNREADABLE = "SELECT 1 FROM messages WHERE inbox_id = ? AND instr(flags_json, 'unparsed') > 0 LIMIT 1";
// An earlier successful wait_for_code by this owner, from the guard's audit rows (kept 90 days by default).
const HAD_CODE = "SELECT EXISTS (SELECT 1 FROM audit_log WHERE owner_id = ? AND action = 'GET /v2/inboxes/:id/code' AND result = 'ok' AND ts < ?) AS seen";

export function withCodeMetrics(handler: (c: Context<AppEnv>) => Promise<Response>): Handler<AppEnv> {
  return async (c) => {
    // Nothing would be recorded: skip the wrapper's lookups and response parsing entirely.
    if (!metricsEnabled(c.env)) return handler(c);
    const started = clock.now();
    const startedIso = new Date().toISOString();
    const p = c.get("principal");
    const ownerId = p.kind === "agent" ? p.ownerId : null;
    const synthetic = isSynthetic(c.env, ownerId);
    const record = (outcome: Outcome, waitedMs: number, latencyMs: number | null) => {
      const waited = bucket(Math.floor(waitedMs / 1000), WAIT_BUCKETS);
      const latency = latencyMs === null ? null : bucket(Math.floor(Math.max(0, latencyMs) / 1000), LATENCY_BUCKETS);
      track(c.env, "wait_for_code", { outcome, waited_s: waited, latency_s: latency ?? "na", synthetic }, { waited_s: waited, latency_s: latency ?? -1 });
    };

    let res: Response;
    try {
      res = await handler(c);
    } catch (error) {
      const waited = clock.now() - started;
      const outcome = error instanceof ApiError ? ERROR_OUTCOMES[error.code] : undefined;
      if (outcome === "timeout") {
        c.executionCtx.waitUntil(
          c.env.DB.prepare(HAS_UNREADABLE).bind(c.req.param("id") ?? "").first().then(
            (row) => record(row ? "unreadable" : "timeout", waited, null),
            () => record("timeout", waited, null),
          ),
        );
      } else if (outcome) {
        record(outcome, waited, null);
      }
      throw error;
    }
    if (res.status === 200) {
      const waited = clock.now() - started;
      const fetchedAt = Date.now();
      const client = clientOf(c.req.header(CLIENT_HEADER));
      c.executionCtx.waitUntil(
        (async () => {
          const body = await res.clone().json<{ code: string | null; received_at: string }>();
          record(body.code ? "code" : "link", waited, fetchedAt - Date.parse(body.received_at));
          if (ownerId === null) return;
          const prior = await c.env.DB.prepare(HAD_CODE).bind(ownerId, startedIso).first<{ seen: number }>();
          if (prior && !prior.seen) track(c.env, "first_code", { client });
        })().catch(() => undefined),
      );
    }
    return res;
  };
}
