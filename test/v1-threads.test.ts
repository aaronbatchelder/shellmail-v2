// test/v1-threads.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { deliver, pass } from "./helpers";
import { countingEnv, migratedAccount, onlyEmailId, v1 } from "./v1-helpers";

describe("GET /api/mail/threads", () => {
  it("groups received and sent mail into conversations", async () => {
    const a = await migratedAccount();
    const mail = (subject: string, headers: string[] = []) =>
      deliver({ from: "p@example.org", to: a.address, subject, text: "hi", auth: pass("example.org"), extraHeaders: headers });
    await mail("Plans");
    const first = await onlyEmailId();
    await v1("POST", "/api/mail/send", a.token, { body_text: "reply", reply_to_id: first });
    await mail("Other");
    const list = await v1("GET", "/api/mail/threads", a.token);
    expect(list.json.count).toBe(2);
    const plans = list.json.threads.find((t: any) => t.subject === "Plans");
    // openapi.json ThreadSummary.
    expect(plans).toMatchObject({ message_count: 2, unread_count: 1, last_message_at: expect.any(String) });
    expect(plans.last_message).toMatchObject({ id: expect.stringMatching(/^snt_/), from_addr: a.address, to_addr: "p@example.org", direction: "outbound" });
    const thread = await v1("GET", `/api/mail/threads/${plans.thread_id}`, a.token);
    expect(thread.json).toMatchObject({ thread_id: plans.thread_id, subject: "Plans", message_count: 2 });
    expect(thread.json.messages.map((m: any) => m.direction)).toEqual(["inbound", "outbound"]);
    expect(thread.json.messages[0]).toMatchObject({ from_addr: "p@example.org", to_addr: a.address, subject: "Plans", body_text: expect.stringMatching(/^hi\s*$/), is_read: false, received_at: expect.any(String) });
    expect(thread.json.messages[1]).toMatchObject({ from_addr: a.address, to_addr: "p@example.org", body_text: "reply", is_read: true });
    expect((await v1("GET", "/api/mail/threads/th_aaaaaaaaaaaaaaaa", a.token)).status).toBe(404);
  });
});

describe("thread cost", () => {
  it("shows the newest 50 messages of a long thread, with bodies for the newest 10, in a few D1 calls", async () => {
    const a = await migratedAccount();
    for (let i = 0; i < 60; i++) {
      await deliver({ from: "p@example.org", to: a.address, subject: `t${i}`, text: `body ${i}`, auth: pass("example.org"), extraHeaders: ["References: <root@victim.example>"] });
    }
    const tid = (await v1("GET", "/api/mail/threads", a.token)).json.threads[0].thread_id;
    const { env: counted, n } = countingEnv();
    const r = await v1("GET", `/api/mail/threads/${tid}`, a.token, undefined, counted);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ message_count: 60, has_more: true });
    expect(r.json.messages).toHaveLength(50);
    // Oldest first within the page, which ends with the newest message.
    expect(r.json.messages.map((m: any) => m.subject).slice(-2)).toEqual(["t58", "t59"]);
    expect(r.json.messages.filter((m: any) => m.body_text !== null)).toHaveLength(10);
    expect(r.json.messages[0]).toMatchObject({ body_text: null, body_html: null, body_omitted: true });
    // 3 for authentication and the audit row, 1 for the mailbox, 2 batches for the thread.
    expect(n.d1Calls).toBeLessThanOrEqual(6);
    expect(n.r2Gets).toBeLessThanOrEqual(10);
    // The next page holds the 10 oldest.
    const older = await v1("GET", `/api/mail/threads/${tid}?offset=50`, a.token);
    expect(older.json.messages.map((m: any) => m.subject)).toEqual(Array.from({ length: 10 }, (_, i) => `t${i}`));
    expect(older.json.has_more).toBe(false);
  }, 30_000);

  it("lists threads without a scan per thread", async () => {
    const a = await migratedAccount();
    const ins = [];
    for (let i = 0; i < 400; i++) {
      ins.push(
        env.DB
          .prepare("INSERT INTO messages (id, inbox_id, received_at, from_address, subject, thread_id, size_bytes, flags_json, body_retained, sender_verified) VALUES (?, ?, ?, 'x@y.z', ?, ?, 1, '[]', 0, 0)")
          .bind(`em_${String(i).padStart(16, "a")}`, a.inboxId, new Date(Date.now() - i * 1000).toISOString(), `s${i}`, `th_${String(i % 200).padStart(16, "b")}`),
      );
    }
    await env.DB.batch(ins);
    const { env: counted, n } = countingEnv();
    const r = await v1("GET", "/api/mail/threads?limit=100", a.token, undefined, counted);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ count: 200 });
    expect(r.json.threads).toHaveLength(100);
    // The newest thread: its first message is s200 (older), its last s0.
    expect(r.json.threads[0]).toMatchObject({ message_count: 2, subject: "s200", last_message: { id: "em_aaaaaaaaaaaaaaa0" } });
    // 3 for authentication and the audit row, 1 for the mailbox, 1 batch for the list.
    expect(n.d1Calls).toBeLessThanOrEqual(5);
    // Linear in the mailbox, not quadratic: about 5,200 rows in all here, where the old per-thread
    // subqueries read 81,801 for the list query alone.
    expect(n.rowsRead).toBeLessThan(10_000);
  });
});
