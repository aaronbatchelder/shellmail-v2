// src/api/app.ts
import { Hono, type Handler, type MiddlewareHandler } from "hono";
import type { Env } from "../env";
import { audit } from "../audit";
import { ApiError, errorBody } from "../lib/errors";
import { ROUTES, authenticate, authorize, type Principal } from "../policy";

export type AppEnv = { Bindings: Env; Variables: { principal: Principal } };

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

function guard(routeKey: string): MiddlewareHandler<AppEnv> {
  const rule = ROUTES[routeKey];
  return async (c, next) => {
    const principal = await authenticate(c.env.DB, c.req.header("Authorization"));
    c.set("principal", principal);
    const ids = {
      ownerId: principal.kind === "owner" || principal.kind === "agent" ? principal.ownerId : null,
      tokenId: principal.kind === "agent" ? principal.tokenId : null,
    };
    const target = c.req.param("id") ?? null;
    try {
      authorize(rule, principal);
    } catch (e) {
      if (rule.auth !== "none") {
        await audit(c.env.DB, { ...ids, action: routeKey, target, result: e instanceof ApiError ? e.code : "error" });
      }
      throw e;
    }
    await next();
    if (rule.auth !== "none") {
      const result = c.error instanceof ApiError ? c.error.code : c.error ? "error" : c.res.status < 400 ? "ok" : String(c.res.status);
      await audit(c.env.DB, { ...ids, action: routeKey, target, result });
    }
  };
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
