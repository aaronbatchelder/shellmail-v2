import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { call, deliver, pass, signup } from "./helpers";

// The migration marks owners who already had an inbox or a code, so they are not counted as new.
it("backfills first_inbox_at and first_code_at from existing rows", async () => {
  const { agent_token: token } = await signup("old@example.com");
  const { agent_token: idle } = await signup("idle@example.com");
  const inbox = (await call("POST", "/v2/inboxes", { token, body: { for: "acme.com" } })).json;
  await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Code", text: "Your code is 482913", auth: pass("acme.com") });
  expect((await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token })).status).toBe(200);
  expect(idle).toBeTruthy();
  await env.DB.prepare("UPDATE owners SET first_inbox_at = NULL, first_code_at = NULL WHERE id <> 'own_detached'").run();
  const migration = env.TEST_MIGRATIONS.find((m) => m.name.startsWith("0009_"))!;
  for (const q of migration.queries.filter((q) => /\bUPDATE owners\b/.test(q))) await env.DB.prepare(q).run();
  const rows = (await env.DB.prepare("SELECT email, first_inbox_at IS NOT NULL AS i, first_code_at IS NOT NULL AS c FROM owners WHERE id <> 'own_detached' ORDER BY email").all()).results;
  expect(rows).toEqual([{ email: "idle@example.com", i: 0, c: 0 }, { email: "old@example.com", i: 1, c: 1 }]);
});
