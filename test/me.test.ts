// test/me.test.ts — GET /v2/me: an agent token asks who it is, whether it is approved, and its limits.
import { beforeEach, describe, expect, it } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { approve, goPath, linkPath, page, start, startAndLink } from "./start-helpers";

beforeEach(() => { memoryOutbox.length = 0; });

const me = (token?: string) => call("GET", "/v2/me", { token });

describe("GET /v2/me", () => {
  it("tells an approved token its profile, its masked owner and its limits", async () => {
    const { agent_token } = await signup("alice@example.com");
    const r = await me(agent_token);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      status: "approved",
      claimed: true,
      profile: "sandbox",
      owner: "a•••@example.com",
      probation_until: null,
      limits: { max_wait_s: 50, inbox_default_ttl: "24h", inbox_max_ttl: "30d", keep_allowed: true, max_live_inboxes: 10, max_inboxes_per_site: 2, site_window_days: 30, inboxes_per_hour: 60 },
      next_step: expect.stringMatching(/create_inbox/),
    });
    expect(r.text).not.toMatch(/alice@|tok_|own_/);
  });

  it("follows the owner's settings", async () => {
    const { owner_key, agent_token } = await signup();
    await call("PUT", "/v2/settings", { token: owner_key, body: { default_ttl: "30m", max_ttl: "2h", allow_keep: false } });
    expect((await me(agent_token)).json.limits).toMatchObject({ inbox_default_ttl: "30m", inbox_max_ttl: "2h", keep_allowed: false });
  });

  it("tells an unapproved token only that it waits for approval, and the link", async () => {
    const s = (await start()).json;
    const r = await me(s.demo.agent_token);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ status: "waiting_for_approval", claimed: false, verify_url: s.verify_url, next_step: expect.any(String) });
    expect(r.json.next_step).toContain(s.verify_url);
    expect(r.json.next_step).toMatch(/same token/);
    expect(r.text).not.toMatch(/unclaimed\+|\.invalid|own_|tok_/);
  });

  it("does not show the email a link went to before approval", async () => {
    const { session } = await startAndLink("pending@example.com");
    const r = await me(session.demo.agent_token);
    expect(r.json.status).toBe("waiting_for_approval");
    expect(r.text).not.toMatch(/pending@|p•••/);
  });

  it("shows the same token as approved, masked, once the human approves", async () => {
    const s = await start();
    await page("POST", goPath(s.json.verify_url), { confirm_code: s.json.user_code, email: "new@example.com" });
    await approve(linkPath("new@example.com"), {}, { confirm_code: s.json.user_code });
    const r = await me(s.json.demo.agent_token);
    expect(r.json).toMatchObject({ status: "approved", claimed: true, profile: "sandbox", owner: "n•••@example.com" });
    expect(r.json).not.toHaveProperty("verify_url");
  });

  it("shows probation and its 3-inbox cap for an agent added to an existing account", async () => {
    await signup("h@example.com");
    const { session, link } = await startAndLink("h@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    const r = await me(session.demo.agent_token);
    expect(r.json).toMatchObject({ status: "approved", owner: "h•••@example.com", limits: { max_live_inboxes: 3 } });
    expect(r.json.probation_until).toMatch(/^\d{4}-/);
  });

  it("refuses no credential, a bad token and the owner key", async () => {
    const { owner_key } = await signup();
    expect((await me()).status).toBe(401);
    expect((await me("sma_nope")).status).toBe(401);
    expect((await me(owner_key)).json.error).toBe("wrong_credential");
  });
});
