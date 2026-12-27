import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.resolve("migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            MAILER_MODE: "memory",
            DOMAIN: "shellmail.test",
            TRY_DOMAIN: "shellmail-try.test",
            TRUSTED_AUTHSERV_ID: "mx.test",
            RATE_KEY_SECRET: "test-rate-key",
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
      include: ["test/**/*.test.ts", "canary/test/**/*.test.ts"],
    },
  };
});
