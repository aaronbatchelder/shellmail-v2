import { afterEach, describe, expect, it, vi } from "vitest";
import { runCanary, type CanaryEnv } from "../src/canary";

afterEach(() => vi.restoreAllMocks());

const SECRETS = ["sma_CANARY_SECRET", "re_RESEND_SECRET", "HB_SECRET"];
const base: CanaryEnv = {
  CANARY_MODE: "fresh",
  API_BASE: "https://api.test",
  FROM_ADDRESS: "ShellMail Canary <canary@canary.shellmail.ai>",
  FROM_DOMAIN: "shellmail.ai",
  CANARY_AGENT_TOKEN: "sma_CANARY_SECRET",
  RESEND_API_KEY: "re_RESEND_SECRET",
  HEARTBEAT_URL: "https://heartbeat.test/api/v1/heartbeat/HB_SECRET",
};
const fixed: CanaryEnv = { ...base, CANARY_MODE: "fixed", FIXED_INBOX_ID: "ibx_fixed" };

interface Call { method: string; url: URL; auth: string | null; body: any; timeout: number | undefined }
interface Mail { email_id: string; codes?: string[]; withheld?: string }

// A fake ShellMail API, Resend and heartbeat. `deliver` decides what arrives for each code sent:
// a code (a trusted email with that code), "withheld" (an email the API withholds), or null (nothing).
function world({ deliver = (code: string): string | null => code, oldCodes = [] as string[], status = {} as Record<string, number> } = {}) {
  const calls: Call[] = [];
  const emails: Mail[] = oldCodes.map((c, i) => ({ email_id: `em_old${i}`, codes: [c] }));
  const reply = (key: string, code: number, json: unknown) => new Response(JSON.stringify(json), { status: status[key] ?? code });
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, url, auth: headers.get("Authorization"), body, timeout: (init.signal as { timeoutMs?: number } | undefined)?.timeoutMs });
    if (url.host === "api.resend.com") {
      const got = deliver(/\b(\d{6})\b/.exec(body.text)![1]!);
      const id = `em_new${emails.length}`;
      if (got === "withheld") emails.push({ email_id: id, withheld: "sender_unverified" });
      else if (got) emails.push({ email_id: id, codes: [got] });
      return reply("send", 200, { id: "re_1" });
    }
    if (url.host === "heartbeat.test") return reply("heartbeat", 200, {});
    switch (`${method} ${url.pathname.replace(/ibx_\w+/, ":id")}`) {
      case "POST /v2/inboxes":
        return reply("create", 201, { inbox_id: "ibx_fresh", address: "fresh@v2test.example" });
      case "GET /v2/inboxes":
        return reply("list", 200, { inboxes: [{ inbox_id: "ibx_fixed", address: "fixed@v2test.example" }] });
      case "GET /v2/inboxes/:id/emails": {
        const after = url.searchParams.get("after");
        const from = after === null ? emails.length - 1 : after === "start" ? 0 : emails.findIndex((e) => e.email_id === after) + 1;
        return reply("emails", 200, { emails: emails.slice(Math.max(0, from)), has_more: false, latest_email_id: emails.at(-1)?.email_id ?? after ?? null });
      }
      case "GET /v2/inboxes/:id/code": {
        const last = emails.at(-1);
        if (!last) return reply("code", 504, { error: "timeout" });
        return last.withheld ? reply("code", 409, { error: "ignored_unverified" }) : reply("code", 200, { code: last.codes![0] });
      }
      case "DELETE /v2/inboxes/:id":
        return reply("delete", 200, { deleted: true });
    }
    return new Response("{}", { status: 404 });
  };
  const hits = (host: string, path = "") => calls.filter((c) => c.url.host === host && c.url.pathname.includes(path));
  let t = 0;
  // A stand-in for AbortSignal.timeout that remembers its duration.
  const timeout = (ms: number) => Object.assign(new AbortController().signal, { timeoutMs: ms });
  const deps = { fetch: fetch as typeof globalThis.fetch, now: () => (t += 500), code: () => "246810", sleep: async () => {}, timeout };
  return { calls, hits, deps };
}

describe("fresh mode", () => {
  it("creates, sends, fetches the code, deletes and pings the heartbeat", async () => {
    const w = world();
    const result = await runCanary(base, w.deps);
    expect(result).toEqual({ ok: true, mode: "fresh", stage: null, latency_ms: expect.any(Number), attempts: 1, delete_failed: false });
    expect(w.calls.map((c) => `${c.method} ${c.url.host}${c.url.pathname}`)).toEqual([
      "POST api.test/v2/inboxes",
      "POST api.resend.com/emails",
      "GET api.test/v2/inboxes/ibx_fresh/code",
      "DELETE api.test/v2/inboxes/ibx_fresh",
      "GET heartbeat.test/api/v1/heartbeat/HB_SECRET",
    ]);
    expect(w.hits("api.resend.com")[0]!.body).toMatchObject({ from: "ShellMail Canary <canary@canary.shellmail.ai>", to: ["fresh@v2test.example"] });
    const wait = w.hits("api.test", "/code")[0]!;
    expect([wait.url.searchParams.get("from_domain"), wait.url.searchParams.get("wait")]).toEqual(["shellmail.ai", "60"]);
  });

  it("sends each credential only to its own service", async () => {
    const w = world();
    await runCanary(base, w.deps);
    for (const c of w.calls) {
      if (c.url.host === "api.test") expect(c.auth).toBe("Bearer sma_CANARY_SECRET");
      if (c.url.host === "api.resend.com") expect(c.auth).toBe("Bearer re_RESEND_SECRET");
      if (c.url.host === "heartbeat.test") expect(c.auth).toBeNull();
    }
  });

  it("retries once, then reports a wrong code to heartbeat/fail, deleting both inboxes", async () => {
    const w = world({ deliver: () => "135791" });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "match", attempts: 2 });
    expect(w.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
    expect(w.hits("heartbeat.test").map((c) => c.url.pathname)).toEqual(["/api/v1/heartbeat/HB_SECRET/fail"]);
  });

  it("passes when the retry succeeds", async () => {
    let sent = 0;
    const w = world({ deliver: (code) => (++sent === 1 ? null : code) });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: true, stage: null, attempts: 2 });
    expect(w.hits("heartbeat.test").map((c) => c.url.pathname)).toEqual(["/api/v1/heartbeat/HB_SECRET"]);
  });

  it("fails at wait when the mail never arrives, with one wait_for_code call per attempt", async () => {
    const w = world({ deliver: () => null });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "wait", latency_ms: null });
    expect(w.hits("api.test", "/code")).toHaveLength(2);
  });

  it("fails as untrusted when its own mail is ignored", async () => {
    const w = world({ deliver: () => "withheld" });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "untrusted" });
  });

  it("stops at the first failing step", async () => {
    const w = world({ status: { create: 401 } });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: false, stage: "create" });
    expect(w.hits("api.resend.com")).toEqual([]);
  });

  it("refuses to run without its settings, and says so to the heartbeat", async () => {
    const w = world();
    expect(await runCanary({ ...base, CANARY_AGENT_TOKEN: undefined }, w.deps)).toMatchObject({ ok: false, stage: "config", attempts: 0 });
    expect(w.calls.map((c) => c.url.pathname)).toEqual(["/api/v1/heartbeat/HB_SECRET/fail"]);
    const silent = world();
    await runCanary({ ...base, HEARTBEAT_URL: undefined }, silent.deps);
    expect(silent.calls).toEqual([]);
  });
});

describe("timeouts and cleanup", () => {
  it("bounds every request: a wait gets its wait plus 15 seconds, anything else 15 seconds", async () => {
    const w = world();
    await runCanary(base, w.deps);
    for (const c of w.calls) expect(c.timeout, `${c.method} ${c.url.pathname}`).toBe(c.url.pathname.endsWith("/code") ? 75_000 : 15_000);
  });

  it("a request that times out fails its step", async () => {
    const w = world();
    const hang = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/code")) throw new DOMException("timed out", "TimeoutError");
      return w.deps.fetch(input, init);
    }) as typeof fetch;
    expect(await runCanary(base, { ...w.deps, fetch: hang })).toMatchObject({ ok: false, stage: "wait" });
  });

  it("reports a failed delete without failing the check", async () => {
    const w = world({ status: { delete: 500 } });
    expect(await runCanary(base, w.deps)).toMatchObject({ ok: true, stage: null, attempts: 1, delete_failed: true });
    expect(w.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(w.hits("heartbeat.test").map((c) => c.url.pathname)).toEqual(["/api/v1/heartbeat/HB_SECRET"]);
  });
});

describe("fixed mode", () => {
  it("ignores codes already in the inbox, checks wait_for_code, and keeps the inbox", async () => {
    const w = world({ oldCodes: ["111111", "222222"] });
    expect(await runCanary(fixed, w.deps)).toMatchObject({ ok: true, mode: "fixed", stage: null, attempts: 1 });
    const waits = w.hits("api.test", "/emails").filter((c) => c.url.searchParams.has("after"));
    expect([waits[0]!.url.searchParams.get("after"), waits[0]!.url.searchParams.get("from_domain")]).toEqual(["em_old1", "shellmail.ai"]);
    expect(w.hits("api.test", "/code")).toHaveLength(1);
    expect(w.calls.filter((c) => c.method === "DELETE" || (c.method === "POST" && c.url.host === "api.test"))).toEqual([]);
  });

  it("fails at wait when only some other code arrives", async () => {
    const w = world({ oldCodes: ["111111"], deliver: () => "135791" });
    expect(await runCanary(fixed, w.deps)).toMatchObject({ ok: false, stage: "wait" });
  });

  it("fails as untrusted when its own mail is withheld", async () => {
    const w = world({ oldCodes: ["111111"], deliver: () => "withheld" });
    expect(await runCanary(fixed, w.deps)).toMatchObject({ ok: false, stage: "untrusted" });
  });

  it("needs FIXED_INBOX_ID", async () => {
    const w = world();
    expect(await runCanary({ ...fixed, FIXED_INBOX_ID: undefined }, w.deps)).toMatchObject({ ok: false, stage: "config" });
  });
});

it("logs one line per run with no secret, address or code", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await runCanary(base, world().deps);
  await runCanary(base, world({ deliver: () => "135791" }).deps);
  expect(log).toHaveBeenCalledTimes(2);
  const text = JSON.stringify(log.mock.calls);
  for (const s of [...SECRETS, "246810", "135791", "fresh@", "v2test", "ibx_"]) expect(text).not.toContain(s);
});

describe("v1 mode", () => {
  const v1env: CanaryEnv = { ...base, CANARY_MODE: "v1", CANARY_AGENT_TOKEN: undefined, CANARY_V1_TOKEN: "sm_V1_SECRET", V1_ADDRESS: "canary-v1@shellmail.ai" };
  // A fake v1 API: /api/mail/otp answers with whatever the last email had.
  function v1world(answer: (code: string) => Record<string, unknown>) {
    const calls: { method: string; url: URL; auth: string | null }[] = [];
    let last: Record<string, unknown> = { found: false };
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ method: init.method ?? "GET", url, auth: new Headers(init.headers).get("Authorization") });
      if (url.host === "api.resend.com") {
        last = answer(/\b(\d{6})\b/.exec(JSON.parse(String(init.body)).text)![1]!);
        return new Response("{}", { status: 200 });
      }
      if (url.host === "heartbeat.test") return new Response("{}", { status: 200 });
      if (url.pathname === "/api/mail/otp") return new Response(JSON.stringify(last), { status: 200 });
      if (init.method === "DELETE") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response("{}", { status: 404 });
    };
    const timeout = (ms: number) => Object.assign(new AbortController().signal, { timeoutMs: ms });
    let t = 0;
    return { calls, deps: { fetch: fetch as typeof globalThis.fetch, now: () => (t += 500), code: () => "246810", sleep: async () => {}, timeout } };
  }

  it("fetches the code through GET /api/mail/otp with the sm_ token, then deletes the email", async () => {
    const w = v1world((code) => ({ found: true, code, email_id: "em_aaaaaaaaaaaaaaaa", sender_verified: true }));
    const result = await runCanary(v1env, w.deps);
    expect(result).toMatchObject({ ok: true, mode: "v1", stage: null, delete_failed: false });
    expect(w.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /emails", "GET /api/mail/otp", "DELETE /api/mail/em_aaaaaaaaaaaaaaaa", "GET /api/v1/heartbeat/HB_SECRET",
    ]);
    expect(w.calls.filter((c) => c.url.host === "api.test").every((c) => c.auth === "Bearer sm_V1_SECRET")).toBe(true);
    expect(w.calls[1]!.url.searchParams.get("from")).toBe("shellmail.ai");
  });

  it("fails on an unverified sender, a wrong code, or nothing at all", async () => {
    expect((await runCanary(v1env, v1world((code) => ({ found: true, code, email_id: "em_x", sender_verified: false })).deps)).stage).toBe("untrusted");
    expect((await runCanary(v1env, v1world(() => ({ found: true, code: "111111", email_id: "em_x", sender_verified: true })).deps)).stage).toBe("match");
    expect((await runCanary(v1env, v1world(() => ({ found: false })).deps)).stage).toBe("wait");
    expect((await runCanary({ ...v1env, CANARY_V1_TOKEN: undefined }, v1world(() => ({})).deps)).stage).toBe("config");
  });
});
