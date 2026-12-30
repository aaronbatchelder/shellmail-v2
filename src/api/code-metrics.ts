// src/api/code-metrics.ts
// Records how each wait_for_code call ended (src/metrics.ts). Reads only the status, the error code and,
// for a 200, whether it found a code or link (and when that mail arrived) or is still waiting. Every lookup runs after the response
// (waitUntil), so none delays or changes it.
import type { Context, Handler } from "hono";
import type { AppEnv } from "./app";
import { CLIENT_HEADER, clientOf } from "../client";
import { ApiError } from "../lib/errors";
import { funnel } from "./start";
import { clock } from "../lib/http";
import { LATENCY_BUCKETS, WAIT_BUCKETS, bucket, isSynthetic, metricsEnabled, track, type Dims } from "../metrics";

type Outcome = Dims<"wait_for_code">["outcome"];

const ERROR_OUTCOMES: Partial<Record<string, Outcome>> = {
  ignored_other_domain: "ignored_other_domain",
  ignored_unverified: "ignored_unverified",
  no_code_found: "no_code_found",
  held_for_owner: "held_for_owner",
  arrived_unrequested: "arrived_unrequested",
};

// Mail wait_for_code skips because it could not be read ('unparsed' also matches html_unparsed).
const HAS_UNREADABLE = "SELECT 1 FROM messages WHERE inbox_id = ? AND instr(flags_json, 'unparsed') > 0 LIMIT 1";
// Marks the owner's first successful wait_for_code, by day (migration 0020). Only the request that sets it counts first_code.
const MARK_FIRST_CODE = "UPDATE owners SET first_code_at = ? WHERE id = ? AND first_code_at IS NULL";

export function withCodeMetrics(handler: (c: Context<AppEnv>) => Promise<Response>): Handler<AppEnv> {
  return async (c) => {
    // Nothing would be recorded: skip the wrapper's lookups and response parsing entirely.
    if (!metricsEnabled(c.env)) return handler(c);
    const started = clock.now();
    const p = c.get("principal");
    const ownerId = p.kind === "agent" ? p.ownerId : null;
    const synthetic = isSynthetic(c.env, ownerId);
    const record = (outcome: Outcome, waitedMs: number, latencyMs: number | null) => {
      const waited = bucket(Math.floor(waitedMs / 1000), WAIT_BUCKETS);
      // Unknown (an unreadable timestamp gives NaN) is "na", never the largest bucket.
      const latency = latencyMs === null || !Number.isFinite(latencyMs) ? null : bucket(Math.floor(Math.max(0, latencyMs) / 1000), LATENCY_BUCKETS);
      track(c.env, "wait_for_code", { outcome, waited_s: waited, latency_s: latency ?? "na", synthetic }, { waited_s: waited, latency_s: latency ?? -1 });
    };

    let res: Response;
    try {
      res = await handler(c);
    } catch (error) {
      const outcome = error instanceof ApiError ? ERROR_OUTCOMES[error.code] : undefined;
      if (outcome) record(outcome, clock.now() - started, null);
      throw error;
    }
    if (res.status === 200) {
      const waited = clock.now() - started;
      const fetchedAt = Date.now();
      const client = clientOf(c.req.header(CLIENT_HEADER));
      c.executionCtx.waitUntil(
        (async () => {
          const body = await res.clone().json<{ status: string; code: string | null; received_at: string }>();
          // A wait that found nothing: "unreadable" when mail it could not read was in the inbox, else "timeout".
          if (body.status === "waiting") {
            const unreadable = await c.env.DB.prepare(HAS_UNREADABLE).bind(c.req.param("id") ?? "").first().catch(() => null);
            return record(unreadable ? "unreadable" : "timeout", waited, null);
          }
          record(body.code ? "code" : "link", waited, fetchedAt - Date.parse(body.received_at));
          // The canary is left out of the funnel.
          if (ownerId === null || synthetic) return;
          // A demo code is the first run working, not a first real code: that is counted once the owner is verified.
          if (p.kind === "agent" && p.tier !== "verified") return funnel(c.env, "demo_code_returned", c.req.header(CLIENT_HEADER) ?? null);
          const marked = await c.env.DB.prepare(MARK_FIRST_CODE).bind(`${new Date(fetchedAt).toISOString().slice(0, 10)}T00:00:00.000Z`, ownerId).run();
          if (marked.meta.changes === 1) track(c.env, "first_code", { client });
        })().catch(() => undefined),
      );
    }
    return res;
  };
}
