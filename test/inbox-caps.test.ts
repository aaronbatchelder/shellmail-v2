// test/inbox-caps.test.ts
// Per-owner caps on inbox creation: per site in a rolling window, and on live inboxes. Reserved role addresses.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESERVED_LOCAL_PARTS, isReservedLocalPart, newAddress } from "../src/lib/addresses";
import { runRetention } from "../src/retention";
import { call, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";
import { start } from "./start-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const DAY_S = 86_400;
type Overrides = Partial<Cloudflare.Env>;
const create = (token: string, body: unknown, overrides?: Overrides) => call("POST", "/v2/inboxes", { token, body, env: overrides });
const del = (token: string, id: string) => call("DELETE", `/v2/inboxes/${id}`, { token });
const backdate = (id: string, days: number) =>
  env.DB.prepare("UPDATE inboxes SET created_at = ? WHERE id = ?").bind(new Date(Date.now() - days * DAY_S * 1000).toISOString(), id).run();

// Makes the next address draws spell exactly these local parts (10 characters of the base32 alphabet).
function forceLocalParts(...parts: string[]) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  vi.restoreAllMocks(); // an earlier spy would otherwise become "real" below
  const real = crypto.getRandomValues.bind(crypto);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(((array: Uint8Array) => {
    if (array.length !== 10 || !parts.length) return real(array);
    const part = parts.shift()!;
    for (let i = 0; i < 10; i++) array[i] = alphabet.indexOf(part[i]!);
    return array;
  }) as typeof crypto.getRandomValues);
}

describe("per-site cap", () => {
  it("allows two inboxes for a site, then refuses the third with site_cap_reached", async () => {
    const { agent_token } = await signup();
    expect((await create(agent_token, { for: "github.com" })).status).toBe(201);
    expect((await create(agent_token, { for: "github.com" })).status).toBe(201);
    const r = await create(agent_token, { for: "github.com" });
    expect(r.status).toBe(429);
    // The codebase's error shape: {error, message, next_step} plus extra fields.
    expect(Object.keys(r.json).sort()).toEqual(["error", "message", "next_step", "retry_after_s"]);
    expect(r.json.error).toBe("site_cap_reached");
    expect(r.json.message).toMatch(/2 inboxes for github\.com in the last 30 days/);
    expect(r.json.next_step).toMatch(/reuse/i);
    expect(r.json.next_step).toMatch(/keep/);
    expect(r.json.retry_after_s).toBeGreaterThan(30 * DAY_S - 60);
    expect(r.json.retry_after_s).toBeLessThanOrEqual(30 * DAY_S);
  });

  it("counts the registrable site: subdomains, www and case share one bucket", async () => {
    const { agent_token } = await signup();
    expect((await create(agent_token, { for: "https://WWW.GitHub.com/signup" })).status).toBe(201);
    expect((await create(agent_token, { for: "login.github.com" })).status).toBe(201);
    expect((await create(agent_token, { for: "github.com" })).json.error).toBe("site_cap_reached");
    // A tenant of a shared suffix is its own site.
    expect((await create(agent_token, { for: "a.vercel.app" })).status).toBe(201);
    expect((await create(agent_token, { for: "b.vercel.app" })).status).toBe(201);
    expect((await create(agent_token, { for: "gitlab.com" })).status).toBe(201);
  });

  it("counts deleted and expired inboxes, so delete-and-recreate does not reset it", async () => {
    const { agent_token } = await signup();
    const a = (await create(agent_token, { for: "acme.com" })).json;
    const b = (await create(agent_token, { for: "acme.com" })).json;
    expect((await del(agent_token, a.inbox_id)).status).toBe(200);
    await env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(b.inbox_id).run();
    expect((await create(agent_token, { for: "acme.com" })).json.error).toBe("site_cap_reached");
  });

  it("puts any_sender inboxes in their own bucket with the same cap", async () => {
    const { agent_token } = await signup();
    expect((await create(agent_token, { any_sender: true })).status).toBe(201);
    expect((await create(agent_token, { any_sender: true })).status).toBe(201);
    const r = await create(agent_token, { any_sender: true });
    expect([r.status, r.json.error]).toEqual([429, "site_cap_reached"]);
    expect(r.json.message).toMatch(/any_sender/);
    expect((await create(agent_token, { for: "acme.com" })).status).toBe(201);
  });

  it("is a rolling window: retry_after_s is when the oldest counted inbox leaves it", async () => {
    const { agent_token } = await signup();
    const old = (await create(agent_token, { for: "acme.com" })).json;
    await create(agent_token, { for: "acme.com" });
    await backdate(old.inbox_id, 29);
    const r = await create(agent_token, { for: "acme.com" });
    expect(r.json.error).toBe("site_cap_reached");
    expect(Math.abs(r.json.retry_after_s - DAY_S)).toBeLessThan(60);
    await backdate(old.inbox_id, 31);
    expect((await create(agent_token, { for: "acme.com" })).status).toBe(201);
  });

  it("is per owner", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    for (let i = 0; i < 2; i++) await create(a.agent_token, { for: "acme.com" });
    expect((await create(b.agent_token, { for: "acme.com" })).status).toBe(201);
  });

  it("covers every token of the owner, not just one", async () => {
    const { owner_key, agent_token } = await signup();
    const second = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json.token;
    await create(agent_token, { for: "acme.com" });
    await create(second, { for: "acme.com" });
    expect((await create(second, { for: "acme.com" })).json.error).toBe("site_cap_reached");
  });

  it("reads SITE_INBOX_CAP and SITE_INBOX_WINDOW_DAYS", async () => {
    const { agent_token } = await signup();
    const o = { SITE_INBOX_CAP: "3", SITE_INBOX_WINDOW_DAYS: "1" };
    const old = (await create(agent_token, { for: "acme.com" }, o)).json;
    for (let i = 0; i < 2; i++) expect((await create(agent_token, { for: "acme.com" }, o)).status).toBe(201);
    const r = await create(agent_token, { for: "acme.com" }, o);
    expect(r.json.message).toMatch(/3 inboxes for acme\.com in the last 1 day\b/);
    expect(r.json.retry_after_s).toBeLessThanOrEqual(DAY_S);
    await backdate(old.inbox_id, 2);
    expect((await create(agent_token, { for: "acme.com" }, o)).status).toBe(201);
  });

  it("falls back to the defaults for a bad value", async () => {
    const { agent_token } = await signup();
    const o = { SITE_INBOX_CAP: "lots", SITE_INBOX_WINDOW_DAYS: "-4" };
    for (let i = 0; i < 2; i++) await create(agent_token, { for: "acme.com" }, o);
    expect((await create(agent_token, { for: "acme.com" }, o)).json.message).toMatch(/2 inboxes for acme\.com in the last 30 days/);
  });

  it("when the cap was lowered, retry_after_s waits for enough inboxes to leave the window", async () => {
    const { agent_token } = await signup();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await create(agent_token, { for: "acme.com" }, { SITE_INBOX_CAP: "5" })).json.inbox_id);
    await backdate(ids[0]!, 20);
    await backdate(ids[1]!, 10);
    // Three counted, cap now 2: the second oldest (10 days old) has to leave too.
    const r = await create(agent_token, { for: "acme.com" });
    expect(Math.abs(r.json.retry_after_s - 20 * DAY_S)).toBeLessThan(60);
  });

  it("holds under parallel requests", async () => {
    const { agent_token } = await signup();
    const results = await Promise.all(Array.from({ length: 6 }, () => create(agent_token, { for: "race.com" })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.json.error === "site_cap_reached")).toHaveLength(4);
  });

  it("does not stop the owner's other sites", async () => {
    const { agent_token } = await signup();
    for (let i = 0; i < 2; i++) await create(agent_token, { for: "acme.com" });
    await create(agent_token, { for: "acme.com" });
    expect((await create(agent_token, { for: "other.com" })).status).toBe(201);
  });

  it("reads the window count off an index", async () => {
    const plan = await env.DB
      .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM inboxes WHERE owner_id = ? AND site_key IS ? AND created_at > ?")
      .bind("own_x", "acme.com", "2026-01-01")
      .all<{ detail: string }>();
    expect(plan.results.map((r) => r.detail).join(" ")).toContain("idx_inboxes_owner_site");
  });
});

describe("live-inbox cap", () => {
  const site = (i: number) => ({ for: `site${i}.com` });

  it("allows ten live inboxes, then refuses with inbox_cap_reached", async () => {
    const { agent_token } = await signup();
    const made = [];
    for (let i = 0; i < 10; i++) {
      const r = await create(agent_token, site(i));
      expect(r.status, String(i)).toBe(201);
      made.push(r.json);
    }
    const r = await create(agent_token, site(10));
    expect(r.status).toBe(429);
    expect(Object.keys(r.json).sort()).toEqual(["error", "message", "next_step"]);
    expect(r.json.error).toBe("inbox_cap_reached");
    expect(r.json.message).toMatch(/10 live inboxes/);
    expect(r.json.next_step).toMatch(/delete an inbox/i);
    expect((await del(agent_token, made[0].inbox_id)).status).toBe(200);
    expect((await create(agent_token, site(10))).status).toBe(201);
  });

  it("does not count expired inboxes", async () => {
    const { agent_token } = await signup();
    const first = (await create(agent_token, site(0))).json;
    for (let i = 1; i < 10; i++) await create(agent_token, site(i));
    await env.DB.prepare("UPDATE inboxes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(first.inbox_id).run();
    expect((await create(agent_token, site(10))).status).toBe(201);
  });

  it("creates the inbox when the cap clears between the refused insert and the check that names the cap", async () => {
    const { agent_token } = await signup();
    const first = (await create(agent_token, site(0), { LIVE_INBOX_CAP: "1" })).json;
    // The live inbox expires a moment from now: after the first insert is refused, before whichCap reads the clock.
    await env.DB.prepare("UPDATE inboxes SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() + 300).toISOString(), first.inbox_id).run();
    const real = env.DB;
    let refusedOnce = false;
    const db = new Proxy(real, {
      get(target, prop) {
        if (prop !== "prepare") return Reflect.get(target, prop).bind?.(target) ?? Reflect.get(target, prop);
        return (sql: string) => {
          const st = target.prepare(sql);
          if (!sql.startsWith("INSERT INTO inboxes")) return st;
          return {
            bind: (...args: unknown[]) => {
              const bound = st.bind(...args);
              return {
                run: async () => {
                  const res = await bound.run();
                  if (!res.meta.changes && !refusedOnce) {
                    refusedOnce = true;
                    await new Promise((r) => setTimeout(r, 500));
                  }
                  return res;
                },
              };
            },
          };
        };
      },
    });
    const r = await create(agent_token, site(1), { LIVE_INBOX_CAP: "1", DB: db as D1Database });
    expect(refusedOnce).toBe(true);
    expect(r.status).toBe(201);
  });

  it("reads LIVE_INBOX_CAP", async () => {
    const { agent_token } = await signup();
    const o = { LIVE_INBOX_CAP: "3" };
    for (let i = 0; i < 3; i++) expect((await create(agent_token, site(i), o)).status).toBe(201);
    const r = await create(agent_token, site(3), o);
    expect([r.status, r.json.error]).toEqual([429, "inbox_cap_reached"]);
    expect(r.json.message).toMatch(/3 live inboxes/);
  });

  it("holds under parallel requests", async () => {
    const { agent_token } = await signup();
    const results = await Promise.all(Array.from({ length: 14 }, (_, i) => create(agent_token, site(i))));
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.filter((r) => r.json.error === "inbox_cap_reached")).toHaveLength(4);
  });

  it("is reported by GET /v2/me", async () => {
    const { agent_token } = await signup();
    const r = await call("GET", "/v2/me", { token: agent_token, env: { LIVE_INBOX_CAP: "7", SITE_INBOX_CAP: "4", SITE_INBOX_WINDOW_DAYS: "14" } });
    expect(r.json.limits).toMatchObject({ max_live_inboxes: 7, max_inboxes_per_site: 4, site_window_days: 14 });
  });
});

describe("metrics", () => {
  it("counts each refusal by cap, with no site or id", async () => {
    const { agent_token } = await signup();
    const m = captureMetrics();
    for (let i = 0; i < 3; i++) await create(agent_token, { for: "acme.com" });
    for (let i = 0; i < 3; i++) await create(agent_token, { any_sender: true });
    await create(agent_token, { for: "other.com" }, { LIVE_INBOX_CAP: "4" });
    expect(m.of("inbox_refused")).toEqual([
      ["site_cap", "true", "false", "none"],
      ["site_cap", "false", "false", "none"],
      ["live_cap", "true", "false", "none"],
    ]);
    expect(JSON.stringify(m.points)).not.toMatch(/acme|other\.com|ibx_|own_/);
  });
});

describe("addresses", () => {
  it("lists the reserved role local parts in one constant", () => {
    for (const part of [
      "abuse", "postmaster", "hostmaster", "webmaster", "security", "admin", "administrator", "root", "support", "info",
      "noreply", "no-reply", "mailer-daemon", "billing", "legal", "privacy", "dmarc", "help", "contact", "sales",
    ]) {
      expect(RESERVED_LOCAL_PARTS, part).toContain(part);
      expect(isReservedLocalPart(part.toUpperCase()), part).toBe(true);
    }
    expect(isReservedLocalPart("abcdefghij")).toBe(false);
  });

  it("never draws a reserved local part", () => {
    forceLocalParts("postmaster", "hostmaster", "abcdefghij");
    expect(newAddress("shellmail.test")).toBe("abcdefghij@shellmail.test");
  });

  it("create_inbox skips a reserved draw", async () => {
    const { agent_token } = await signup();
    forceLocalParts("postmaster", "qqqqqqqqqq");
    expect((await create(agent_token, { for: "acme.com" })).json.address).toBe("qqqqqqqqqq@shellmail.test");
  });

  it("never hands out the address of a deleted inbox again", async () => {
    const { agent_token } = await signup();
    forceLocalParts("aaaaaaaaaa");
    const first = (await create(agent_token, { for: "acme.com" })).json;
    expect((await del(agent_token, first.inbox_id)).status).toBe(200);
    forceLocalParts("aaaaaaaaaa", "bbbbbbbbbb");
    expect((await create(agent_token, { for: "other.com" })).json.address).toBe("bbbbbbbbbb@shellmail.test");
  });

  it("never hands out an address again even after retention removed its row", async () => {
    forceLocalParts("cccccccccc");
    const s = await start();
    expect(s.json.demo.address).toBe(`cccccccccc@${env.TRY_DOMAIN}`);
    // Past 72 h unapproved: retention deletes the owner and its inbox rows.
    await env.DB.prepare("UPDATE owners SET unclaimed_expires_at = '2000-01-01T00:00:00.000Z' WHERE tier = 'unclaimed'").run();
    await runRetention(env);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes").first<{ n: number }>())!.n).toBe(0);
    await expect(
      env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, created_at) VALUES ('ibx_again', 'own_x', ?, '2026-01-01')").bind(s.json.demo.address).run(),
    ).rejects.toThrow(/UNIQUE constraint failed: inboxes\.address/);
  });
});
