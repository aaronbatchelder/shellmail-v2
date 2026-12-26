// src/index.ts
import * as Sentry from "@sentry/cloudflare";
import type { Env } from "./env";
import { app } from "./api/router";
import { handleEmail } from "./inbound/handler";
import { runRetention } from "./retention";
import { sentryOptions } from "./sentry";
import { TELEMETRY_CRON, sendTelemetry } from "./telemetry";

const handler = {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
    await handleEmail(message, env);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(controller.cron === TELEMETRY_CRON ? sendTelemetry(env) : runRetention(env));
  },
} satisfies ExportedHandler<Env>;

// Errors from every entry point go to Sentry when SENTRY_DSN is set; see src/sentry.ts for what may be sent.
export default Sentry.withSentry(sentryOptions, handler);
