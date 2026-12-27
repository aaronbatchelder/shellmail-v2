import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

// The pool only isolates storage per test file, so wipe D1 and R2 before each test.
// Anything a test file seeds in beforeAll is wiped too: seed in beforeEach.
beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
