// src/api/app.ts
import { Hono, type Context, type Handler, type MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { audit } from "../audit";
import { ApiError, errorBody } from "../lib/errors";
import { ROUTES, authenticate, authorize, claimRequired, type Principal } from "../policy";
import { nowIso } from "../lib/time";
import { rateKeySecret } from "../lib/ratekeys";
import { verifyTokenFor, verifyUrlFor } from "../start";
import { report } from "../sentry";

export type AppEnv = {
  Bindings: Env;
  // auditTarget / auditDetail let a handler say what it acted on (e.g. the new token's id), never email content.
  Variables: { principal: Principal; auditTarget?: string; auditDetail?: Record<string, unknown> };
};

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json(errorBody(err), err.status as 400);
    console.error("unhandled error", err);
    report.error(err);
    return c.json({ error: "internal_error", message: "Something went wrong on our side.", next_step: "Try again; if it keeps failing, report it." }, 500);
  });
  app.notFound((c) =>
    c.json({ error: "not_found", message: "No such endpoint.", next_step: "See the ShellMail v2 API docs." }, 404),
  );
  return app;
}

// The link a token's human should open to approve it, if its session is still pending; else null.
export async function pendingVerifyUrl(c: Context<AppEnv>, tokenId: string): Promise<string | null> {
  const id = await c.env.DB
    .prepare("SELECT id FROM start_sessions WHERE token_id = ? AND status = 'pending' AND expires_at > ?")
    .bind(tokenId, nowIso())
    .first<string>("id");
  return id ? verifyUrlFor(new URL(c.req.url).origin, await verifyTokenFor(rateKeySecret(c.env), id)) : null;
}

// An unclaimed token is told which link its human should open, if its session is still pending.
async function withVerifyUrl(c: Context<AppEnv>, p: Principal, refusal: unknown): Promise<unknown> {
  if (!(refusal instanceof ApiError && refusal.code === "claim_required" && p.kind === "agent")) return refusal;
  const url = await pendingVerifyUrl(c, p.tokenId);
  return url ? claimRequired(url) : refusal;
}

const guards = new WeakSet<Function>();

export function isGuard(h: Function): boolean {
  return guards.has(h);
}

function guard(routeKey: string): MiddlewareHandler<AppEnv> {
  const rule = ROUTES[routeKey];
  const middleware: MiddlewareHandler<AppEnv> = async (c, next) => {
    const principal = await authenticate(c.env.DB, c.req.header("Authorization"));
    c.set("principal", principal);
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
