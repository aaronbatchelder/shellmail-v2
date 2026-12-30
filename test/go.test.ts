// test/go.test.ts — the approval pages (proposal 5.3, 5.7, 5.8; section 7 tests 8-10, 13, 14).
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { turnstile } from "../src/turnstile";
import { call, emailKey, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";
import { approve, deny, goPath, linkPath, page, poll, start, startAndLink } from "./start-helpers";

const TURNSTILE_ON = { TURNSTILE_SITE_KEY: "0x4AAAAAAA-site", TURNSTILE_SECRET: "0x4AAAAAAA-secret" };
const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).bind(...args).first<{ n: number }>())!.n;

beforeEach(() => { memoryOutbox.length = 0; });
afterEach(() => vi.restoreAllMocks());

async function session(body: Record<string, unknown> = {}, opts: Parameters<typeof start>[1] = {}) {
  const s = (await start(body, opts)).json;
  return { ...s, go: goPath(s.verify_url) };
}

describe("GET /go/:token", () => {
  it("shows the client, a field for the code, an empty email field and the Turnstile widget, never the code", async () => {
    const s = await session({ email: "human@example.com", client: "mcp/2.0.1" });
    const r = await page("GET", s.go, {}, { env: TURNSTILE_ON });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(r.text).not.toContain(s.user_code);
    expect(r.text).toContain('name="confirm_code"');
    expect(r.text).toContain("mcp/2.0.1");
    expect(r.text).not.toContain("human@example.com");
    expect(r.text).toContain('value=""');
    expect(r.text).toContain('data-action="go-link"');
    expect(r.text).toContain('<form method="post"');
    expect(r.text).toContain('class="cf-turnstile" data-sitekey="0x4AAAAAAA-site"');
    // The only script is Turnstile's.
    expect([...r.text.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual(['<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer>']);
  });

  it("sends safe headers", async () => {
    const s = await session();
    const r = await page("GET", s.go, {}, { env: TURNSTILE_ON });
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const csp = r.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src https://challenges.cloudflare.com");
    // Without Turnstile, no script may run at all.
    expect((await page("GET", s.go)).headers.get("Content-Security-Policy")).not.toContain("script-src");
  });

  it("accepts the typed code in any case, with or without the dash", async () => {
    const s = await session();
    expect((await page("POST", s.go, { confirm_code: ` ${s.user_code.replace("-", "").toLowerCase()} `, email: "h@example.com" })).status).toBe(200);
  });

  it("is a 404 for an unknown, malformed or expired link", async () => {
    const s = await session();
    expect((await page("GET", `/go/${"a".repeat(32)}`)).status).toBe(404);
    expect((await page("GET", "/go/BBBB-BBBB")).status).toBe(404);
    expect((await page("GET", "/go/AAAA-1111")).status).toBe(404);
    await env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(new Date(Date.now() - 1000).toISOString()).run();
    const r = await page("GET", s.go);
    expect(r.status).toBe(404);
    expect(r.text).not.toContain(s.user_code);
  });

  it("escapes what was typed when showing the form again", async () => {
    const s = await session();
    const r = await page("POST", s.go, { confirm_code: s.user_code, email: `o'brien"<b>@${env.DOMAIN}` });
    expect(r.status).toBe(400);
    expect(r.text).toContain("value=\"o&#39;brien&quot;&lt;b&gt;@");
    expect(r.text).not.toContain("<b>@");
  });

  it("limits misses per network: the 31st unknown link in an hour is refused", async () => {
    for (let i = 0; i < 30; i++) expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "198.51.100.1" })).status).toBe(404);
    expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "198.51.100.1" })).status).toBe(429);
    expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "198.51.100.2" })).status).toBe(429); // same /24
    expect((await page("GET", "/go/BBBB-BBBB", {}, { ip: "203.0.113.1" })).status).toBe(404);
  });

  it("says sign-in by link is unavailable when Turnstile is not configured off memory mode", async () => {
    const s = await session();
    const r = await page("GET", s.go, {}, { env: { MAILER_MODE: "resend" } });
    expect(r.status).toBe(503);
    expect(r.text).not.toContain("<form");
    expect(r.text).toContain("TURNSTILE_SITE_KEY and TURNSTILE_SECRET");
  });
});

describe("POST /go/:token sends a magic link", () => {
  it("sends nothing at /v2/start, nothing on a failing Turnstile token, one link on a passing one", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const s = await session({ email: "human@example.com" });
    expect(memoryOutbox).toHaveLength(0);

    verify.mockResolvedValueOnce(false);
    const bad = await page("POST", s.go, { confirm_code: s.user_code, email: "human@example.com", "cf-turnstile-response": "bad" }, { env: TURNSTILE_ON, ip: "203.0.113.5" });
    expect(bad.status).toBe(403);
    expect(bad.text).toContain("<form");
    expect(memoryOutbox).toHaveLength(0);
    expect(await count("owner_codes")).toBe(0);

    verify.mockResolvedValueOnce(true);
    const ok = await page("POST", s.go, { confirm_code: s.user_code, email: "human@example.com", "cf-turnstile-response": "good" }, { env: TURNSTILE_ON, ip: "203.0.113.5" });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("Check your email");
    expect(verify.mock.calls.map((c) => [c[1], c[2]])).toEqual([["bad", "203.0.113.5"], ["good", "203.0.113.5"]]);
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0]!.to).toBe("human@example.com");
    // Never the code: an existing owner must read it from their own agent (consent phishing).
    expect(memoryOutbox[0]!.text).not.toContain(s.user_code);
    expect(memoryOutbox[0]!.text).not.toContain(s.user_code.replace("-", ""));
    expect(linkPath("human@example.com")).toMatch(/^\/go\/link\/[a-z2-7]{32}$/);
    const row = await env.DB.prepare("SELECT email, purpose, session_id, attempts FROM owner_codes").first<any>();
    expect(row).toEqual({ email: "human@example.com", purpose: "link", session_id: expect.stringMatching(/^ses_/), attempts: 0 });
    // The link itself is stored only as a hash.
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM owner_codes").all())).not.toContain(linkPath("human@example.com").slice(9));
  });

  it("without a Turnstile token, sends nothing when Turnstile is on", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const s = await session();
    expect((await page("POST", s.go, { confirm_code: s.user_code, email: "human@example.com" }, { env: TURNSTILE_ON })).status).toBe(403);
    expect(verify).toHaveBeenCalledWith(expect.anything(), "", expect.any(String), { hostname: "shellmail.test", action: "go-link" });
    expect(memoryOutbox).toHaveLength(0);
  });

  it("needs no Turnstile in memory mode without keys", async () => {
    const verify = vi.spyOn(turnstile, "verify");
    const s = await session();
    expect((await page("POST", s.go, { confirm_code: s.user_code, email: "human@example.com" })).status).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    expect(memoryOutbox).toHaveLength(1);
  });

  it("fails closed without Turnstile keys off memory mode", async () => {
    const s = await session();
    const r = await page("POST", s.go, { confirm_code: s.user_code, email: "human@example.com" }, { env: { MAILER_MODE: "resend", RESEND_API_KEY: "re_x" } });
    expect(r.status).toBe(503);
    expect(memoryOutbox).toHaveLength(0);
    expect(await count("owner_codes")).toBe(0);
  });

  it("refuses reserved and malformed emails", async () => {
    const s = await session();
    for (const email of [`x@${env.DOMAIN}`, `x@${env.TRY_DOMAIN}`, "unclaimed+own_x@unclaimed.invalid", "not an email"]) {
      const r = await page("POST", s.go, { confirm_code: s.user_code, email });
      expect(r.status, email).toBe(400);
      expect(r.text).toContain("<form");
    }
    expect(memoryOutbox).toHaveLength(0);
  });

  it("shares the owner-code limits per email: the 6th mail in an hour across Gmail variants is refused", async () => {
    const variants = ["a.b@gmail.com", "ab+1@gmail.com", "AB@googlemail.com", "a.b+x@gmail.com", "ab@gmail.com"];
    for (const [i, email] of variants.entries()) {
      const s = await session({}, { ip: `203.0.113.${i + 1}` });
      expect((await page("POST", s.go, { confirm_code: s.user_code, email }, { ip: `198.51.${i}.1` })).status, email).toBe(200);
    }
    const s = await session({}, { ip: "203.0.113.99" });
    const r = await page("POST", s.go, { confirm_code: s.user_code, email: "a.b@gmail.com" }, { ip: "198.51.99.1" });
    expect(r.status).toBe(429);
    expect(memoryOutbox).toHaveLength(5);
    // The same buckets as POST /v2/owners: signup is refused too.
    expect((await call("POST", "/v2/owners", { body: { email: "ab@gmail.com" } })).status).toBe(429);
    expect(await count("rate_events WHERE key = ?", await emailKey("code", "ab@gmail.com"))).toBe(5);
  });

  it("spends the owner-mail budget: at OWNER_MAIL_DAILY_CAP it answers mailer_busy and sends nothing", async () => {
    const cap = { OWNER_MAIL_DAILY_CAP: "1" };
    const s = await session();
    expect((await page("POST", s.go, { confirm_code: s.user_code, email: "one@example.com" }, { env: cap })).status).toBe(200);
    const other = await session({}, { ip: "203.0.113.77" });
    const r = await page("POST", other.go, { confirm_code: other.user_code, email: "two@example.com" }, { env: cap });
    expect(r.status).toBe(503);
    expect(r.text).toContain("Try again in 24 hours.");
    expect(memoryOutbox.map((m) => m.to)).toEqual(["one@example.com"]);
  });

  it("refuses the 11th attempt on one code in a day, failed Turnstile checks included", async () => {
    const verify = vi.spyOn(turnstile, "verify").mockResolvedValue(false);
    const s = await session();
    for (let i = 0; i < 10; i++) expect((await page("POST", s.go, { confirm_code: s.user_code, email: "h@example.com" }, { env: TURNSTILE_ON, ip: `203.0.113.${i}` })).status).toBe(403);
    verify.mockResolvedValue(true);
    const r = await page("POST", s.go, { confirm_code: s.user_code, email: "h@example.com" }, { env: TURNSTILE_ON, ip: "198.51.100.200" });
    expect(r.status).toBe(429);
    expect(memoryOutbox).toHaveLength(0);
  });

  it("a newer link replaces the older one for the same email", async () => {
    const s = await session();
    await page("POST", s.go, { confirm_code: s.user_code, email: "h@example.com" });
    const first = linkPath("h@example.com");
    await page("POST", s.go, { confirm_code: s.user_code, email: "h@example.com" });
    expect(linkPath("h@example.com")).not.toBe(first);
    expect(await count("owner_codes")).toBe(1);
    expect(await env.DB.prepare("SELECT email FROM start_sessions").first<string>("email")).toBe("h@example.com");
  });

  it("counts link_sent and the link mail", async () => {
    const m = captureMetrics();
    const s = await session({ client: "cli/2.0.0" });
    await page("POST", s.go, { confirm_code: s.user_code, email: "h@example.com" });
    expect(m.of("start_funnel")).toContainEqual(["link_sent", "cli"]);
    expect(m.of("owner_code_email")).toEqual([["link", "sent"]]);
  });
});

describe("POST /v2/owners/verify leaves magic links alone", () => {
  it("does not spend a link's attempts on code guesses, nor delete it on success", async () => {
    await signup("h@example.com");
    const s = await session();
    await page("POST", s.go, { confirm_code: s.user_code, email: "h@example.com" });
    for (let i = 0; i < 6; i++) await call("POST", "/v2/owners/verify", { body: { email: "h@example.com", code: "000000" } });
    expect(await env.DB.prepare("SELECT attempts FROM owner_codes WHERE purpose = 'link'").first<number>("attempts")).toBe(0);
    await call("POST", "/v2/owners/recover", { body: { email: "h@example.com" } });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
    expect((await call("POST", "/v2/owners/verify", { body: { email: "h@example.com", code } })).status).toBe(200);
    expect(await count("owner_codes WHERE purpose = 'link'")).toBe(1);
  });
});

describe("/go/link/:token approves or denies", () => {
  const tokenRow = (token: string) =>
    env.DB.prepare("SELECT t.owner_id, t.revoked_at, o.tier FROM tokens t JOIN owners o ON o.id = t.owner_id WHERE t.token_hash = ?")
      .bind(token);
  const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const ownerOf = async (token: string) => tokenRow(await sha(token)).first<{ owner_id: string; revoked_at: string | null; tier: string }>();

  it("a GET alone (a mail scanner's prefetch) approves nothing", async () => {
    const { session, link } = await startAndLink("human@example.com");
    const r = await page("GET", link);
    expect(r.status).toBe(200);
    expect(r.text).not.toContain(session.user_code);
    expect(r.text).toContain('name="confirm_code"');
    expect(r.text).toContain('name="action" value="approve"');
    expect(r.text).toContain('name="action" value="deny"');
    expect(r.text).toContain("human@example.com");
    expect((await page("GET", link)).status).toBe(200);
    expect((await poll(session.session_secret)).json.status).toBe("pending");
    expect(await env.DB.prepare("SELECT status FROM start_sessions").first<string>("status")).toBe("pending");
    expect(await env.DB.prepare("SELECT attempts FROM owner_codes").first<number>("attempts")).toBe(0);
  });

  it("approving with a new email: poll returns the demo's own token, and no response to the agent holds an owner key", async () => {
    const s = await start({ client: "mcp/2.0.1" });
    const go = goPath(s.json.verify_url);
    await page("POST", go, { email: "new@example.com", confirm_code: s.json.user_code });
    const r = await approve(linkPath("new@example.com"), {}, { confirm_code: s.json.user_code });
    expect(r.status).toBe(200);
    const p = await poll(s.json.session_secret);
    expect(p.json).toMatchObject({ status: "approved", agent_token: s.json.demo.agent_token, profile: "sandbox", approved_by: "n•••@example.com" });
    for (const text of [s.text, p.text]) expect(text).not.toMatch(/smo_/);
    // The token now has full Sandbox use: it may create inboxes on DOMAIN.
    const inbox = await call("POST", "/v2/inboxes", { token: p.json.agent_token, body: { any_sender: true } });
    expect(inbox.status).toBe(201);
    expect(inbox.json.address).toMatch(/@shellmail\.test$/);
  });

  it("approving with a new email makes the unclaimed owner a verified one, and shows its key once", async () => {
    const { session, link } = await startAndLink("new@example.com");
    const r = await approve(link, {}, { confirm_code: session.user_code });
    const key = /smo_[a-z2-7]{32}/.exec(r.text)?.[0];
    expect(key).toBeTruthy();
    expect(r.text).toContain("not shown again");
    const owner = await env.DB.prepare("SELECT email, email_verified_at, tier, unclaimed_expires_at, settings_json, origin_client FROM owners WHERE id <> 'own_detached'").first<any>();
    expect(owner).toMatchObject({ email: "new@example.com", tier: "verified", unclaimed_expires_at: null, settings_json: null });
    expect(owner.email_verified_at).toBeTruthy();
    expect((await call("GET", "/v2/tokens", { token: key })).status).toBe(200);
    expect((await ownerOf(session.demo.agent_token))!.tier).toBe("verified");
    // Reloading shows no key, and the link is spent.
    for (const method of ["GET", "POST"] as const) {
      const again = await page(method, link, { action: "approve" });
      expect(again.status).toBe(404);
      expect(again.text).not.toMatch(/smo_/);
    }
  });

  it("approving with an existing owner's email adds the agent without touching that owner's key", async () => {
    const { owner_key } = await signup("h@example.com");
    const before = await env.DB.prepare("SELECT id, owner_key_hash FROM owners WHERE email = 'h@example.com'").first<{ id: string; owner_key_hash: string }>();
    memoryOutbox.length = 0;
    const { session, link } = await startAndLink("h@example.com", { client: "cli/2.0.0" });
    // The link mail never carries the code the owner has to type.
    expect(memoryOutbox.map((m) => m.text).join("\n")).not.toContain(session.user_code);
    const r = await approve(link, {}, { confirm_code: session.user_code });
    expect(r.status).toBe(200);
    expect(r.text).toContain("Added agent");
    expect(r.text).toContain("cli/2.0.0");
    expect(r.text).not.toMatch(/smo_/);
    const after = await env.DB.prepare("SELECT id, owner_key_hash FROM owners WHERE email = 'h@example.com'").first();
    expect(after).toEqual(before);
    expect((await call("GET", "/v2/tokens", { token: owner_key })).status).toBe(200);
    expect((await ownerOf(session.demo.agent_token))!.owner_id).toBe(before!.id);
    // The demo inbox moved with it, and the unclaimed owner is gone.
    const listed = (await call("GET", "/v2/owner/inboxes", { token: owner_key })).json.inboxes;
    expect(listed.map((i: any) => i.inbox_id)).toContain(session.demo.inbox_id);
    expect(await count("owners WHERE id <> 'own_detached'")).toBe(1);
    expect(await count("owners WHERE tier = 'unclaimed'")).toBe(0);
    const p = await poll(session.session_secret);
    expect(p.json.agent_token).toBe(session.demo.agent_token);
  });

  it("applies the existing owner's token caps to the approval", async () => {
    const { owner_key } = await signup("h@example.com");
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 49) " +
        "INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) SELECT 'tok_seed' || i, (SELECT id FROM owners WHERE id <> 'own_detached'), 'seed' || i, 'sandbox', '2026-01-01' FROM n",
    ).run();
    expect((await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json.error).toBe("too_many_tokens");
    // 50 live: no 51st by approval either.
    const { session, link } = await startAndLink("h@example.com");
    const r = await approve(link, {}, { confirm_code: session.user_code });
    expect(r.status).toBe(429);
    expect(r.text).toContain("50 live agent tokens");
    expect((await poll(session.session_secret)).json.status).toBe("pending");
  });

  it("applies the existing owner's 20-an-hour token limit to the approval", async () => {
    const { owner_key } = await signup("h@example.com");
    for (let i = 0; i < 20; i++) await call("POST", "/v2/tokens", { token: owner_key, body: {} });
    const { session, link } = await startAndLink("h@example.com");
    expect((await approve(link, {}, { confirm_code: session.user_code })).status).toBe(429);
  });

  it("deny revokes the token, ends the session and expires the demo", async () => {
    const { session, link } = await startAndLink("h@example.com");
    const r = await deny(link);
    expect(r.status).toBe(200);
    expect(r.text).toContain("Denied");
    expect((await call("GET", "/v2/inboxes", { token: session.demo.agent_token })).status).toBe(401);
    const p = await poll(session.session_secret);
    expect([p.status, p.json.error]).toEqual([410, "session_denied"]);
    const owner = await env.DB.prepare("SELECT tier, unclaimed_expires_at FROM owners WHERE id <> 'own_detached'").first<any>();
    expect(owner.tier).toBe("unclaimed");
    expect(owner.unclaimed_expires_at <= new Date().toISOString()).toBe(true);
    expect(await count("inboxes WHERE expires_at > ?", new Date().toISOString())).toBe(0);
    expect((await approve(link, {}, { confirm_code: session.user_code })).status).toBe(404);
  });

  it("a link is good for 5 attempts", async () => {
    const { link, code } = await startAndLink("h@example.com");
    for (let i = 0; i < 5; i++) expect((await page("POST", link, { action: "maybe" })).status).toBe(400);
    expect((await approve(link, {}, { confirm_code: code })).status).toBe(404);
  });

  it("refuses a link to a second email once one was sent for the session, even with the right code", async () => {
    const { go, link, code } = await startAndLink("first@example.com");
    expect((await page("POST", go, { email: "second@example.com", confirm_code: code })).status).toBe(409);
    expect(memoryOutbox.map((m) => m.to)).toEqual(["first@example.com"]);
    expect((await approve(link, {}, { confirm_code: code })).status).toBe(200);
    expect(await env.DB.prepare("SELECT email FROM owners WHERE id <> 'own_detached'").first<string>("email")).toBe("first@example.com");
  });

  it("refuses the 11th attempt on one session in a day, decisions included", async () => {
    const { link, code } = await startAndLink("h@example.com"); // 1
    for (let i = 0; i < 4; i++) await page("POST", link, { action: "maybe" }); // 2-5
    // Five more, as if from other requests today.
    await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5) INSERT INTO rate_events (key, ts) SELECT 'go-code:' || (SELECT id FROM start_sessions), ? FROM n")
      .bind(new Date().toISOString()).run();
    const r = await approve(link, {}, { confirm_code: code }); // 11
    expect(r.status).toBe(429);
    expect(await env.DB.prepare("SELECT status FROM start_sessions").first<string>("status")).toBe("pending");
  });

  it("is a 404 for an unknown or malformed link, and for an expired session", async () => {
    expect((await page("GET", `/go/link/${"a".repeat(32)}`)).status).toBe(404);
    expect((await page("POST", "/go/link/x", { action: "approve" })).status).toBe(404);
    const { link, code } = await startAndLink("h@example.com");
    await env.DB.prepare("UPDATE start_sessions SET expires_at = ?").bind(new Date(Date.now() - 1000).toISOString()).run();
    expect((await page("GET", link)).status).toBe(404);
    expect((await approve(link, {}, { confirm_code: code })).status).toBe(404);
  });

  it("counts approved and denied, and a new owner's signup", async () => {
    const m = captureMetrics();
    const a = await startAndLink("a@example.com", { client: "mcp/2.0.1" });
    await approve(a.link, {}, { confirm_code: a.code });
    const b = await startAndLink("b@example.com", { client: "cli/2.0.0" });
    await deny(b.link);
    const steps = m.of("start_funnel").filter(([step]) => step === "approved" || step === "denied");
    expect(steps).toEqual([["approved", "mcp"], ["denied", "cli"]]);
    expect(m.of("owner_signup")).toEqual([["unset", "mcp"]]);
  });

  it("audits the signup and the added agent on the owner", async () => {
    const { owner_key } = await signup("h@example.com");
    const { session, link } = await startAndLink("h@example.com");
    await approve(link, {}, { confirm_code: session.user_code });
    const entries = (await call("GET", "/v2/audit", { token: owner_key })).json.entries;
    expect(entries.map((e: any) => e.action)).toContain("owner.agent_added");
  });
});

describe("the approval link carries no code, and the human types it", () => {
  const ownerEmails = () => env.DB.prepare("SELECT email FROM owners WHERE tier = 'verified'").all<{ email: string }>().then((r) => r.results.map((o) => o.email));
  const plain = (code: string) => code.replace("-", "");

  it("verify_url holds an unguessable token, not the user code, and /go/<user code> is not found", async () => {
    const s = await session();
    expect(s.verify_url).toMatch(/^https:\/\/shellmail\.test\/go\/[a-z2-7]{32}$/);
    expect(s.verify_url).not.toContain(s.user_code);
    expect(s.verify_url.toUpperCase()).not.toContain(plain(s.user_code));
    for (const path of [`/go/${s.user_code}`, `/go/${plain(s.user_code)}`, `/go/${plain(s.user_code).toLowerCase()}`]) {
      expect((await page("GET", path)).status, path).toBe(404);
      expect((await page("POST", path, { email: "h@example.com", confirm_code: s.user_code })).status, path).toBe(404);
    }
    expect(memoryOutbox).toHaveLength(0);
    // Each counts as a miss, like any other unknown link.
    expect(await count("rate_events WHERE key LIKE 'go-miss:%'")).toBe(6);
    // Only a hash of the token is stored.
    const token = goPath(s.verify_url).slice(4);
    expect(JSON.stringify(await env.DB.prepare("SELECT * FROM start_sessions").all())).not.toContain(token);
  });

  it("no /go page shows the user code", async () => {
    const pages: string[] = [];
    const a = await session({ client: "mcp/2.0.1" });
    pages.push((await page("GET", a.go, {}, { env: TURNSTILE_ON })).text);
    pages.push((await page("GET", a.go)).text);
    pages.push((await page("POST", a.go, { email: "a@example.com", confirm_code: "BBBB-BBBB" })).text);
    pages.push((await page("POST", a.go, { email: "a@example.com" })).text);
    pages.push((await page("POST", a.go, { email: "a@example.com", confirm_code: a.user_code })).text);
    const newLink = linkPath("a@example.com");
    pages.push((await page("GET", newLink)).text);
    pages.push((await approve(newLink, {}, { confirm_code: "BBBB-BBBB" })).text);
    await signup("b@example.com");
    const b = await session({}, { ip: "203.0.113.9" });
    await page("POST", b.go, { email: "b@example.com", confirm_code: b.user_code });
    const oldLink = linkPath("b@example.com");
    pages.push((await page("GET", oldLink)).text);
    pages.push((await approve(oldLink, {}, { confirm_code: "BBBB-BBBB" })).text);
    for (const [i, html] of pages.entries()) {
      expect(html, `page ${i}`).not.toContain(a.user_code);
      expect(html, `page ${i}`).not.toContain(plain(a.user_code));
      expect(html, `page ${i}`).not.toContain(b.user_code);
      expect(html, `page ${i}`).not.toContain(plain(b.user_code));
    }
    expect(pages[0]).toContain('name="confirm_code"');
  });

  it("a missing or wrong code sends no mail and leaves the session open to the right one", async () => {
    const s = await session();
    for (const fields of <Record<string, string>[]>[{ email: "first@example.com" }, { email: "first@example.com", confirm_code: "BBBB-BBBB" }, { email: "first@example.com", confirm_code: "nonsense" }]) {
      const r = await page("POST", s.go, fields);
      expect(r.status).toBe(400);
      expect(r.text).toContain("<form");
      expect(r.text).toContain("not the code your agent shows");
      // The typed email is kept, the code is not.
      expect(r.text).toContain('value="first@example.com"');
    }
    expect(memoryOutbox).toHaveLength(0);
    expect(await count("owner_codes")).toBe(0);
    expect(await env.DB.prepare("SELECT email, link_sent_at, browser_hash FROM start_sessions").first()).toEqual({ email: null, link_sent_at: null, browser_hash: null });
    // Each spent an attempt.
    expect(await count("rate_events WHERE key LIKE 'go-code:%'")).toBe(3);
    // Someone with the code may still use another email.
    const ok = await page("POST", s.go, { email: "second@example.com", confirm_code: plain(s.user_code).toLowerCase() });
    expect(ok.status).toBe(200);
    expect(memoryOutbox.map((m) => m.to)).toEqual(["second@example.com"]);
  });

  it("approving a new account needs the typed code: without it or with a wrong one, nothing is approved", async () => {
    const { session: s, link } = await startAndLink("new@example.com");
    const shown = await page("GET", link);
    expect(shown.text).toContain('name="confirm_code"');
    for (const fields of <Record<string, string>[]>[{}, { confirm_code: "BBBB-BBBB" }]) {
      const r = await approve(link, {}, fields);
      expect(r.status).toBe(400);
      expect(r.text).toContain("not the code your agent shows");
      expect(r.text).not.toMatch(/smo_/);
    }
    expect(await ownerEmails()).toEqual([]);
    expect(await env.DB.prepare("SELECT tier FROM owners WHERE id <> 'own_detached'").first<string>("tier")).toBe("unclaimed");
    expect((await poll(s.session_secret)).json.status).toBe("pending");
    const r = await approve(link, {}, { confirm_code: s.user_code });
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/smo_[a-z2-7]{32}/);
    expect(await ownerEmails()).toEqual(["new@example.com"]);
    expect((await poll(s.session_secret)).json.status).toBe("approved");
  });

  it("the poll returns the same verify_url as start while pending", async () => {
    const s = await session();
    const p = await poll(s.session_secret);
    expect(p.json.status).toBe("pending");
    expect(p.json.verify_url).toBe(s.verify_url);
    expect((await page("GET", goPath(p.json.verify_url))).status).toBe(200);
  });
});
