// src/index.ts
import type { Env } from "./env";
import { app } from "./api/router";
import { handleEmail } from "./inbound/handler";

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
    await handleEmail(message, env);
  },
} satisfies ExportedHandler<Env>;
