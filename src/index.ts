// src/index.ts
import * as Sentry from "@sentry/cloudflare";
import type { Env } from "./env";
import { app } from "./api/router";
import { sendHeldDigests } from "./held-digest";
import { handleEmail } from "./inbound/handler";
import { runRetention } from "./retention";
import { sentryOptions } from "./sentry";
import { TELEMETRY_CRON, sendTelemetry } from "./telemetry";

const handler = {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
    await handleEmail(message, env);
  },
  // Awaited as well as passed to waitUntil, so the Sentry wrapper sees the work finish (and flushes its
  // report) before the invocation ends.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const work = controller.cron === TELEMETRY_CRON ? sendTelemetry(env) : runRetention(env).then(() => sendHeldDigests(env));
    ctx.waitUntil(work);
    await work;
  },
} satisfies ExportedHandler<Env>;

// Errors from every entry point go to Sentry when SENTRY_DSN is set; see src/sentry.ts for what may be sent.
// Without a DSN the plain handlers run and Sentry is never initialised, so a deployment without it pays
// nothing for it. withSentry rewrites the object it is given, so it gets its own copy.
export const entries = {
  plain: handler,
  sentry: Sentry.withSentry(sentryOptions, { ...handler }),
};
const pick = (env: Env) => (env.SENTRY_DSN ? entries.sentry : entries.plain);

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => pick(env).fetch(request, env, ctx),
  email: (message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) => pick(env).email(message, env, ctx),
  scheduled: (controller: ScheduledController, env: Env, ctx: ExecutionContext) => pick(env).scheduled(controller, env, ctx),
} satisfies ExportedHandler<Env>;
