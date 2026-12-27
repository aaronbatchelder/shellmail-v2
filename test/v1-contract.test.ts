// test/v1-contract.test.ts
// The v1 contract, run against a local Worker with a token loaded by the migration, as staging will be.
import { env } from "cloudflare:workers";
import { describe, it } from "vitest";
import { buildImport } from "../scripts/lib/migrate";
import { newSecret } from "../src/lib/crypto";
import { CASES, type Api } from "./v1-contract/contract";
import { call, deliver, pass, signup } from "./helpers";

async function migratedApi(): Promise<Api> {
  const token = newSecret("sm");
  const { statements } = await buildImport(
    { addresses: [{ address: "contract-test@shellmail.ai", token, recovery_email: "owner@example.com", plan: "reef", created_at: null }] },
    { token_format: "plaintext" },
    { domain: "shellmail.test", now: new Date().toISOString() },
  );
  await env.DB.batch(statements.map((s) => env.DB.prepare(s.sql).bind(...s.params)));
  const sandbox = await signup("sandbox-owner@example.com");
  const address = "contract-test@shellmail.test";
  return {
    address,
    sendTo: "contract-sink@example.com",
    token,
    sandboxToken: sandbox.agent_token,
    call: async (method, path, body, t) => call(method, path, { token: t === null ? undefined : (t ?? token), body }),
    receive: async ({ subject, text }) => {
      await deliver({ from: "no-reply@contract.example", to: address, subject, text, auth: pass("contract.example") });
    },
  };
}

describe("v1 contract (from v1's public documents)", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s", async (_id, c) => {
    await c.run(await migratedApi());
  });
});
