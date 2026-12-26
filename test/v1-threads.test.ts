// test/v1-threads.test.ts
import { describe, expect, it } from "vitest";
import { deliver, pass } from "./helpers";
import { migratedAccount, onlyEmailId, v1 } from "./v1-helpers";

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
