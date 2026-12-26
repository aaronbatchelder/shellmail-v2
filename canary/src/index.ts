// canary/src/index.ts
import { runCanary, type CanaryEnv } from "./canary";

export default {
  async scheduled(_controller: ScheduledController, env: CanaryEnv, ctx: ExecutionContext) {
    ctx.waitUntil(runCanary(env));
  },
} satisfies ExportedHandler<CanaryEnv>;
