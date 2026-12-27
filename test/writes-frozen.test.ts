// test/writes-frozen.test.ts
// WRITES_FROZEN=on (docs/cutover-runbook.md, rollback R1): v2 stops changing anything a rollback export
// would have to carry back, while reads still work.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { call, signup } from "./helpers";
import { migratedAccount, mailTo, onlyEmailId, v1 } from "./v1-helpers";

const frozen = { WRITES_FROZEN: "on" };

describe("WRITES_FROZEN", () => {
  it("refuses every v1 and v2 write with 503, and still serves reads", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    const { owner_key } = await signup("owner@example.com");
    await mailTo(a.address);
    const id = await onlyEmailId();
    const writes = [
      await v1("PATCH", `/api/mail/${id}`, a.token, { is_read: true }, frozen),
      await v1("DELETE", `/api/mail/${id}`, a.token, undefined, frozen),
      await v1("POST", "/api/mail/send", a.token, { to: "u@example.com", subject: "s", body_text: "b" }, frozen),
      await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/x" }, frozen),
      await v1("DELETE", "/api/addresses/me", a.token, undefined, frozen),
      await call("POST", "/api/recover", { body: { address: a.address, recovery_email: "owner@example.com" }, env: frozen as never }),
      await call("PATCH", `/v2/tokens/${a.tokenId}`, { token: owner_key, body: { profile: "sandbox" }, env: frozen as never }),
      await call("DELETE", `/v2/tokens/${a.tokenId}`, { token: owner_key, env: frozen as never }),
    ];
    for (const r of writes) expect([r.status, r.json.code ?? r.json.error]).toEqual([503, "writes_frozen"]);
    // The v1 error shape on /api, v2's on /v2.
    expect(writes[0]!.json.error).toEqual(expect.any(String));
    expect((await v1("GET", "/api/mail", a.token, undefined, frozen)).json.emails).toHaveLength(1);
    expect((await call("GET", "/health", { env: frozen as never })).status).toBe(200);
    expect(await env.DB.prepare("SELECT read_at, (SELECT revoked_at FROM tokens WHERE id = ?) AS revoked FROM messages").bind(a.tokenId).first()).toEqual({ read_at: null, revoked: null });
  });

  // A replacement's first use moves the address and revokes the v1 token: a write, whatever the method.
  it("refuses a replacement token's first use, on reads too, and records no use of any token", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await call("POST", "/api/recover", { body: { address: a.address, recovery_email: "owner@example.com" } });
    const { memoryOutbox } = await import("../src/mailer");
    const fresh = /\b(sm_[a-z2-7]{32})\b/.exec(memoryOutbox.at(-1)!.text)![1]!;
    const r = await v1("GET", "/api/mail", fresh, undefined, frozen);
    expect([r.status, r.json.code]).toEqual([503, "writes_frozen"]);
    expect((await v1("GET", "/api/mail", a.token, undefined, frozen)).status).toBe(200);
    const rows = (await env.DB.prepare("SELECT id, revoked_at, last_used_at, replaces_token_id IS NOT NULL AS pending FROM tokens ORDER BY pending").all()).results;
    expect(rows).toEqual([
      { id: a.tokenId, revoked_at: null, last_used_at: null, pending: 0 },
      { id: expect.any(String), revoked_at: null, last_used_at: null, pending: 1 },
    ]);
    expect(await env.DB.prepare("SELECT assigned_token FROM inboxes").first<string>("assigned_token")).toBe(a.tokenId);
  });
});

