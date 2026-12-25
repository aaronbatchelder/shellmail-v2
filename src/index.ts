// src/index.ts
import type { Env } from "./env";
import { app } from "./api/router";

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
  // Stub so test helpers type-check; replaced by the real pipeline in Task 10.
  async email(_message: ForwardableEmailMessage, _env: Env, _ctx: ExecutionContext) {},
} satisfies ExportedHandler<Env>;
