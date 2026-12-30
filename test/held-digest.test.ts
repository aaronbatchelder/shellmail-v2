// One email a day to an owner who has new mail held for them: counts per site, never a code or subject.
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { sendHeldDigests } from "../src/held-digest";
import { memoryOutbox } from "../src/mailer";
import worker from "../src/index";
import { call, deliver, pass, signup } from "./helpers";

const DAY = 24 * 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function setup(email = "owner@example.com") {
  const { agent_token } = await signup(email);
  const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } })).json;
  memoryOutbox.length = 0;
  return { token: agent_token, inbox };
}
const held = (to: string, code = "482913", domain = "acme.com") =>
  deliver({ from: `no-reply@${domain}`, to, subject: `Please verify your device ${code}`, text: `Verification code: ${code}`, auth: pass(domain) });
const digestAt = async () => (await env.DB.prepare("SELECT held_digest_at FROM owners WHERE email = 'owner@example.com'").first<{ held_digest_at: string | null }>())!.held_digest_at;

describe("held mail digest", () => {
  it("emails the owner counts per site, with no code or subject, once a day", async () => {
    const { inbox } = await setup();
    await held(inbox.address, "482913");
    await held(inbox.address, "582913");
    await sendHeldDigests(env);
    expect(memoryOutbox).toHaveLength(1);
    const mail = memoryOutbox[0]!;
    expect(mail.to).toBe("owner@example.com");
    expect(mail.text).toContain("acme.com: 2");
    expect(mail.text).toMatch(/GET \/v2\/owner\/inboxes/);
    expect(`${mail.subject}\n${mail.text}`).not.toMatch(/482913|582913|verify your device/i);
    expect(await digestAt()).not.toBeNull();

    // More held mail the same day waits for tomorrow's digest.
    await held(inbox.address, "682913");
    await sendHeldDigests(env);
    expect(memoryOutbox).toHaveLength(1);
    // A day later: the first two were in the last digest, the third was not.
    await env.DB.prepare("UPDATE messages SET received_at = ? WHERE subject NOT LIKE '%682913'").bind(ago(DAY + 120_000)).run();
    await env.DB.prepare("UPDATE owners SET held_digest_at = ? WHERE id <> 'own_detached'").bind(ago(DAY + 60_000)).run();
    await sendHeldDigests(env);
    expect(memoryOutbox).toHaveLength(2);
    // Only mail since the last digest is counted.
    expect(memoryOutbox[1]!.text).toContain("acme.com: 1");
  });

  it("sends nothing without new held mail", async () => {
    const { inbox } = await setup();
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Verify your email", text: "Your code is 482913", auth: pass("acme.com") });
    await sendHeldDigests(env);
    expect(memoryOutbox).toEqual([]);
  });

  it("skips held mail from unverified senders and unclaimed owners", async () => {
    const { inbox } = await setup();
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Please verify your device", text: "Verification code: 482913" });
    await sendHeldDigests(env);
    expect(memoryOutbox).toEqual([]);
    await held(inbox.address);
    await env.DB.prepare("UPDATE owners SET tier = 'unclaimed' WHERE id <> 'own_detached'").run();
    await sendHeldDigests(env);
    expect(memoryOutbox).toEqual([]);
  });

  it("skips, and tries again later, when the owner mail budget is spent", async () => {
    const { inbox } = await setup();
    await held(inbox.address);
    await sendHeldDigests({ ...env, OWNER_MAIL_DAILY_CAP: "0" });
    expect(memoryOutbox).toEqual([]);
    expect(await digestAt()).toBeNull();
    await sendHeldDigests(env);
    expect(memoryOutbox).toHaveLength(1);
  });

  it("spends no digest budget while the owner mail budget is spent", async () => {
    const { inbox } = await setup();
    await held(inbox.address);
    // Signup and recovery mail filled owner-mail to its cap of 4. Three runs then must burn no held-digest slot.
    await env.DB.prepare("DELETE FROM rate_events").run();
    for (let i = 0; i < 4; i++) await env.DB.prepare("INSERT INTO rate_events (key, ts) VALUES ('owner-mail', ?)").bind(new Date().toISOString()).run();
    for (let i = 0; i < 3; i++) await sendHeldDigests({ ...env, OWNER_MAIL_DAILY_CAP: "4", HELD_DIGEST_DAILY_CAP: "1" });
    expect(memoryOutbox).toEqual([]);
    expect(await rateCount("held-digest")).toBe(0);
    // Once owner-mail frees up, the digest goes out.
    await env.DB.prepare("DELETE FROM rate_events WHERE key = 'owner-mail'").run();
    await sendHeldDigests({ ...env, OWNER_MAIL_DAILY_CAP: "4", HELD_DIGEST_DAILY_CAP: "1" });
    expect(memoryOutbox).toHaveLength(1);
  });

  it("ignores held-looking mail that fails the inbox's sender rule: another site, or unverified", async () => {
    const { inbox } = await setup();
    // Verified, but from a site the inbox is not for.
    await held(inbox.address, "482913", "evil.example");
    // Unverified, claiming to be the site.
    await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Please verify your device", text: "Verification code: 582913" });
    const rows = (await env.DB.prepare("SELECT held_reason FROM messages").all<{ held_reason: string | null }>()).results;
    expect(rows.map((r) => r.held_reason)).toEqual([null, null]);
    await sendHeldDigests(env);
    expect(memoryOutbox).toEqual([]);
    expect(await digestAt()).toBeNull();
    // Mail from the inbox's own site is still held.
    await held(inbox.address);
    await sendHeldDigests(env);
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0]!.text).toContain("acme.com: 1");
    expect(memoryOutbox[0]!.text).not.toContain("evil.example");
  });

  it("still holds mail from any verified site in an any_sender inbox", async () => {
    const { token } = await setup();
    const inbox = (await call("POST", "/v2/inboxes", { token, body: { any_sender: true } })).json;
    await held(inbox.address, "482913", "evil.example");
    const row = await env.DB.prepare("SELECT held_reason FROM messages").first<{ held_reason: string | null }>();
    expect(row!.held_reason).toBe("new_sign_in");
  });

  const rateCount = async (key: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key = ?").bind(key).first<{ n: number }>())!.n;
  async function owners(n: number) {
    for (let i = 0; i < n; i++) {
      const { agent_token } = await signup(`o${i}@example.com`);
      const inbox = (await call("POST", "/v2/inboxes", { token: agent_token, body: { for: "acme.com" } })).json;
      await held(inbox.address);
    }
    memoryOutbox.length = 0;
    await env.DB.prepare("DELETE FROM rate_events").run();
  }

  it("has its own daily cap, HELD_DIGEST_DAILY_CAP (default 20)", async () => {
    await owners(3);
    await sendHeldDigests({ ...env, HELD_DIGEST_DAILY_CAP: "2" });
    expect(memoryOutbox).toHaveLength(2);
    expect(await rateCount("held-digest")).toBe(2);
    await sendHeldDigests({ ...env, HELD_DIGEST_DAILY_CAP: "2" });
    expect(memoryOutbox).toHaveLength(2);
  });

  it("never takes more than a quarter of OWNER_MAIL_DAILY_CAP, so signup mail keeps its share", async () => {
    await owners(3);
    await sendHeldDigests({ ...env, OWNER_MAIL_DAILY_CAP: "8" });
    expect(memoryOutbox).toHaveLength(2);
    expect(await rateCount("owner-mail")).toBe(2);
  });

  it("claims the owner before spending budget, so overlapping runs spend one unit", async () => {
    await owners(1);
    await Promise.all([sendHeldDigests(env), sendHeldDigests(env), sendHeldDigests(env)]);
    expect(memoryOutbox).toHaveLength(1);
    expect(await rateCount("held-digest")).toBe(1);
    expect(await rateCount("owner-mail")).toBe(1);
  });

  it("runs from the hourly cron", async () => {
    const { inbox } = await setup();
    await held(inbox.address);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(memoryOutbox).toHaveLength(1);
    vi.restoreAllMocks();
  });
});
