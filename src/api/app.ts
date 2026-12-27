// src/api/app.ts
import { Hono, type Handler, type MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { audit } from "../audit";
import { ApiError, errorBody } from "../lib/errors";
import { ROUTES, authenticate, authorize, type Principal } from "../policy";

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
    return c.json({ error: "internal_error", message: "Something went wrong on our side.", next_step: "Try again; if it keeps failing, report it." }, 500);
  });
  app.notFound((c) =>
    c.json({ error: "not_found", message: "No such endpoint.", next_step: "See https://shellmail.ai/llms.txt for the API." }, 404),
  );
  return app;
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
      authorize(rule, principal);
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

export function principalOf(c: { get(key: "principal"): Principal }) {
  return c.get("principal");
}
