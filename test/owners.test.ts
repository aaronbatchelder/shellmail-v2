// test/owners.test.ts
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";

const lastCode = () => /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];

beforeEach(() => { memoryOutbox.length = 0; });

describe("signup", () => {
  it("sends a code and returns an owner key and a sandbox agent token", async () => {
    const start = await call("POST", "/v2/owners", { body: { email: "New@Example.com " } });
    expect(start.status).toBe(202);
    expect(memoryOutbox.at(-1)!.to).toBe("new@example.com");

    const done = await call("POST", "/v2/owners/verify", { body: { email: "new@example.com", code: lastCode(), intended_use: "codes" } });
    expect(done.status).toBe(200);
    expect(done.json.owner_key).toMatch(/^smo_/);
    expect(done.json.agent_token).toMatch(/^sma_/);
    expect(done.json.profile).toBe("sandbox");

    const owner = await env.DB.prepare("SELECT intended_use, email_verified_at FROM owners WHERE email = 'new@example.com'").first<any>();
    expect(owner.intended_use).toBe("codes");
    expect(owner.email_verified_at).toBeTruthy();
  });

  it("explains that reading and sending are coming", async () => {
    await call("POST", "/v2/owners", { body: { email: "r@example.com" } });
    const done = await call("POST", "/v2/owners/verify", { body: { email: "r@example.com", code: lastCode(), intended_use: "reading" } });
    expect(done.json.profile).toBe("sandbox");
    expect(done.json.note).toMatch(/coming/i);
  });

  it("rejects bad emails", async () => {
    const r = await call("POST", "/v2/owners", { body: { email: "nope" } });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("invalid_email");
  });

  it("locks the code after 5 wrong guesses", async () => {
    await call("POST", "/v2/owners", { body: { email: "g@example.com" } });
    const code = lastCode();
    for (let i = 0; i < 5; i++) {
      const wrong = await call("POST", "/v2/owners/verify", { body: { email: "g@example.com", code: "000000" === code ? "111111" : "000000" } });
      expect(wrong.json.error).toBe("invalid_code");
    }
    const right = await call("POST", "/v2/owners/verify", { body: { email: "g@example.com", code } });
    expect(right.json.error).toBe("invalid_code");
  });

  it("rate-limits code requests per email", async () => {
    for (let i = 0; i < 5; i++) await call("POST", "/v2/owners", { body: { email: "rl@example.com" } });
    const r = await call("POST", "/v2/owners", { body: { email: "rl@example.com" } });
    expect(r.status).toBe(429);
  });
});

describe("existing owners and recovery", () => {
  it("signup answers the same for new and existing emails, but sends existing owners a recovery code", async () => {
    await signup("dup@example.com");
    memoryOutbox.length = 0;
    const existing = await call("POST", "/v2/owners", { body: { email: "dup@example.com" } });
    expect(memoryOutbox.at(-1)!.to).toBe("dup@example.com");
    expect(memoryOutbox.at(-1)!.subject).toBe("Your ShellMail recovery code");
    const fresh = await call("POST", "/v2/owners", { body: { email: "fresh@example.com" } });
    expect(memoryOutbox.at(-1)!.subject).toBe("Your ShellMail setup code");
    expect(existing.status).toBe(202);
    expect([existing.status, existing.text]).toEqual([fresh.status, fresh.text]);
    expect(existing.json).toEqual({
      status: "code_sent",
      message: "We sent a 6-digit code to that email.",
      next_step: "POST /v2/owners/verify with the email and the code.",
    });
  });

  it("recovery issues a new owner key and revokes the old one", async () => {
    const first = await signup("rec@example.com");
    const start = await call("POST", "/v2/owners/recover", { body: { email: "rec@example.com" } });
    expect(start.status).toBe(202);
    const done = await call("POST", "/v2/owners/verify", { body: { email: "rec@example.com", code: lastCode() } });
    expect(done.json.owner_key).toMatch(/^smo_/);
    expect(done.json.agent_token).toBeUndefined();
    expect(done.json.owner_key).not.toBe(first.owner_key);
    // That the old key stops working is tested in Task 6, once GET /v2/tokens exists.
  });

  it("recover does not reveal whether an email exists", async () => {
    const r = await call("POST", "/v2/owners/recover", { body: { email: "ghost@example.com" } });
    expect(r.status).toBe(202);
    expect(memoryOutbox.length).toBe(0);
  });
});

describe("intended_use", () => {
  it("is kept on the owner row and appears in no audit row or log line", async () => {
    const lines: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => void lines.push(JSON.stringify(args))),
    );
    await call("POST", "/v2/owners", { body: { email: "iu@example.com" } });
    await call("POST", "/v2/owners/verify", { body: { email: "iu@example.com", code: lastCode(), intended_use: "sending" } });
    spies.forEach((s) => s.mockRestore());

    expect((await env.DB.prepare("SELECT intended_use FROM owners WHERE id <> 'own_detached'").first<any>()).intended_use).toBe("sending");
    const rows = (await env.DB.prepare("SELECT * FROM audit_log").all()).results;
    expect(rows).toContainEqual(expect.objectContaining({ action: "owner.signup", detail_json: null }));
    expect(JSON.stringify(rows)).not.toMatch(/sending|intended_use/);
    expect(lines.join()).not.toMatch(/sending|intended_use/);
  });
});
