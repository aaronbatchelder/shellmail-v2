// test/v1-retention.test.ts
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { runRetention } from "../src/retention";
import { migratedAccount, mailTo, v1 } from "./v1-helpers";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

it("deletes mail older than the inbox's message_ttl_days, with its raw object", async () => {
  const a = await migratedAccount();
  await mailTo(a.address, { subject: "old" });
  await mailTo(a.address, { subject: "new" });
  await env.DB.prepare("UPDATE messages SET received_at = ? WHERE subject = 'old'").bind(ago(8)).run();
  const summary = await runRetention(env);
  expect(summary.messages_expired).toBe(1);
  expect((await v1("GET", "/api/mail", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["new"]);
  expect((await env.MAIL.list({ prefix: `${a.inboxId}/` })).objects).toHaveLength(1);
});

it("keeps mail in inboxes without a message ttl", async () => {
  const a = await migratedAccount();
  await env.DB.prepare("UPDATE inboxes SET message_ttl_days = NULL").run();
  await mailTo(a.address);
  await env.DB.prepare("UPDATE messages SET received_at = ?").bind(ago(400)).run();
  expect((await runRetention(env)).messages_expired).toBe(0);
});

it("deletes sent mail after 7 days and rollback tombstones after 30", async () => {
  const a = await migratedAccount();
  await v1("POST", "/api/mail/send", a.token, { to: "u@example.com", subject: "s", body_text: "b" });
  await env.DB.prepare("UPDATE sent_messages SET created_at = ?").bind(ago(8)).run();
  await env.DB.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('mail', 'x', ?), ('mail', 'y', ?)").bind(ago(31), ago(1)).run();
  expect(await runRetention(env)).toMatchObject({ sent_deleted: 1, v1_deletions_deleted: 1 });
});
