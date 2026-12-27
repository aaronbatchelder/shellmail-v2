// src/api/app.ts
import { Hono, type Context, type Handler, type MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { audit } from "../audit";
import { ApiError, errorBody, isV1Path, v1ErrorBody } from "../lib/errors";
import { track } from "../metrics";
import { ROUTES, authenticate, authorize, claimRequired, type Principal } from "../policy";
import { nowIso } from "../lib/time";
import { formatUserCode } from "../start";
import { report } from "../sentry";

export type AppEnv = {
  Bindings: Env;
  // auditTarget / auditDetail let a handler say what it acted on (e.g. the new token's id), never email content.
  Variables: { principal: Principal; auditTarget?: string; auditDetail?: Record<string, unknown> };
};

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError((err, c) => {
    const body = isV1Path(c.req.path) ? v1ErrorBody : errorBody;
    if (err instanceof ApiError) return c.json(body(err), err.status as 400);
    console.error("unhandled error", err);
    report.error(err);
    return c.json(body(new ApiError(500, "internal_error", "Something went wrong on our side.", "Try again; if it keeps failing, report it.")), 500);
  });
  app.notFound((c) => {
    const e = new ApiError(404, "not_found", "No such endpoint.", "See the ShellMail v2 API docs.");
    return c.json(isV1Path(c.req.path) ? v1ErrorBody(e) : errorBody(e), 404);
  });
  return app;
}

function credentialPrefix(header: string | undefined): "sm" | "sma" | "smo" | "other" {
  const secret = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? "")?.[1] ?? "";
  return secret.startsWith("sma_") ? "sma" : secret.startsWith("smo_") ? "smo" : secret.startsWith("sm_") ? "sm" : "other";
}

// An unclaimed token is told which link its human should open, if its session is still pending.
async function withVerifyUrl(c: Context<AppEnv>, p: Principal, refusal: unknown): Promise<unknown> {
  if (!(refusal instanceof ApiError && refusal.code === "claim_required" && p.kind === "agent")) return refusal;
  const code = await c.env.DB
    .prepare("SELECT user_code FROM start_sessions WHERE token_id = ? AND status = 'pending' AND expires_at > ?")
    .bind(p.tokenId, nowIso())
    .first<string>("user_code");
  return code ? claimRequired(`${new URL(c.req.url).origin}/go/${formatUserCode(code)}`) : refusal;
}

const guards = new WeakSet<Function>();

export function isGuard(h: Function): boolean {
  return guards.has(h);
}

function guard(routeKey: string): MiddlewareHandler<AppEnv> {
  const rule = ROUTES[routeKey];
  const write = !routeKey.startsWith("GET ") && /^[A-Z]+ \/(api|v2)\//.test(routeKey);
  const middleware: MiddlewareHandler<AppEnv> = async (c, next) => {
    // WRITES_FROZEN=on (src/env.ts): before anything is authenticated, audited or changed. Reads still
    // authenticate, without writing anything (no replacement takes over, no use is recorded).
    const frozen = c.env.WRITES_FROZEN?.trim().toLowerCase() === "on";
    if (write && frozen) {
      throw new ApiError(503, "writes_frozen", "This server is not taking changes right now.", "Try again later.");
    }
    const principal = await authenticate(c.env.DB, c.req.header("Authorization"), { frozen });
    c.set("principal", principal);
    // A credential that matched nothing, by its prefix only: after cutover, a rise in "sm" means v1 tokens
    // that did not migrate (docs/cutover-runbook.md, D).
    if (principal.kind === "invalid") track(c.env, "token_auth_failed", { prefix: credentialPrefix(c.req.header("Authorization")) });
    const ids = {
      ownerId: principal.kind === "owner" || principal.kind === "agent" ? principal.ownerId : null,
      tokenId: principal.kind === "agent" ? principal.tokenId : null,
    };
    const target = c.req.param("id")?.slice(0, 64) ?? null;
    try {
      try {
        authorize(rule, principal);
      } catch (refusal) {
        throw await withVerifyUrl(c, principal, refusal);
      }
    } catch (e) {
      if (rule.auth !== "none") {
        const entry = { ...ids, action: routeKey, target, result: e instanceof ApiError ? e.code : "error" };
        // An owner-less refusal would never be shown or purged, and anyone could grow the table with them.
        if (entry.ownerId === null) console.warn("refused", JSON.stringify(entry));
        else await audit(c.env.DB, entry);
      }
      throw e;
    }
    await next();
    if (rule.auth !== "none") {
      const result = c.error instanceof ApiError ? c.error.code : c.error ? "error" : c.res.status < 400 ? "ok" : String(c.res.status);
      await audit(c.env.DB, { ...ids, action: routeKey, target: c.get("auditTarget") ?? target, result, detail: c.get("auditDetail") });
    }
  };
  guards.add(middleware);
  return middleware;
}

// The only way to add a route. Throws at startup if the route has no policy rule.
export function register(app: Hono<AppEnv>, routeKey: string, handler: Handler<AppEnv>): void {
  if (!ROUTES[routeKey]) throw new Error(`No policy rule for ${routeKey}`);
  const [method, path] = routeKey.split(" ");
  app.on(method, path, guard(routeKey), handler);
}
