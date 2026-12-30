// test/site-optout.test.ts — a site opting out of ShellMail: POST /v2/optout checks its well-known file, and
// POST /v2/inboxes then refuses that site with 403 site_opted_out.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPTOUT_MAX_BYTES, checkWellKnown, isPublicIp, optoutNet, optoutSite } from "../src/optout";
import { call, deliver, pass, signup } from "./helpers";
import { captureMetrics } from "./metrics-helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

const DOH = "https://cloudflare-dns.com/dns-query";
type Handler = (req: Request) => Response | Promise<Response>;

// Answers DNS-over-HTTPS lookups from `dns` (host -> addresses; missing hosts get none) and other URLs from `web`.
// Every request is recorded. A URL with no handler fails the test loudly.
function net(web: Record<string, Handler>, dns: Record<string, string[]> = { "acme.com": ["93.184.216.34"], "www.acme.com": ["93.184.216.34"] }) {
  const seen: Request[] = [];
  vi.spyOn(optoutNet, "fetch").mockImplementation(async (req: Request) => {
    seen.push(req);
    const url = new URL(req.url);
    if (`${url.origin}${url.pathname}` === DOH) {
      const name = url.searchParams.get("name")!;
      const type = url.searchParams.get("type");
      const addrs = (dns[name] ?? []).filter((a) => (type === "AAAA" ? a.includes(":") : !a.includes(":")));
      return Response.json({ Status: 0, Answer: addrs.map((data) => ({ name, type: type === "AAAA" ? 28 : 1, data })) });
    }
    const h = web[req.url];
    if (!h) throw new Error(`unexpected fetch ${req.url}`);
    return h(req);
  });
  return seen;
}

const FILE = "https://acme.com/.well-known/shellmail-optout";
const ok = (body = "shellmail-optout\n") => () => new Response(body, { status: 200, headers: { "Content-Type": "text/plain" } });
const optout = (domain: unknown, ip = "203.0.113.9") => call("POST", "/v2/optout", { body: { domain }, ip });
const create = (token: string, body: unknown) => call("POST", "/v2/inboxes", { token, body });
const addOptout = (site: string, source = "manual") =>
  env.DB.prepare("INSERT INTO site_optouts (site, source, created_at) VALUES (?, ?, ?)").bind(site, source, new Date().toISOString()).run();

describe("POST /v2/inboxes for an opted-out site", () => {
  it("refuses with 403 site_opted_out, in the usual error shape, telling the agent to use its human's email", async () => {
    const { agent_token } = await signup();
    await addOptout("acme.com");
    const r = await create(agent_token, { for: "acme.com" });
    expect(r.status).toBe(403);
    expect(Object.keys(r.json).sort()).toEqual(["error", "message", "next_step"]);
    expect(r.json.error).toBe("site_opted_out");
    expect(r.json.message).toContain("acme.com");
    expect(r.json.message).toMatch(/asked not to receive ShellMail addresses/);
    expect(r.json.next_step).toMatch(/ask your human/i);
    expect(r.json.next_step).toMatch(/own email/i);
  });

  it("covers the whole registrable domain: subdomains, www, URLs and case", async () => {
    const { agent_token } = await signup();
    await addOptout("acme.com");
    for (const f of ["login.acme.com", "https://WWW.Acme.com/signup", "ACME.COM"]) {
      expect((await create(agent_token, { for: f })).json.error).toBe("site_opted_out");
    }
    // Another site, and a lookalike, are not covered.
    expect((await create(agent_token, { for: "acme.co" })).status).toBe(201);
    expect((await create(agent_token, { for: "notacme.com" })).status).toBe(201);
  });

  it("counts the refusal by reason only: no site in the metric", async () => {
    const { agent_token } = await signup();
    await addOptout("acme.com");
    const m = captureMetrics();
    await create(agent_token, { for: "acme.com" });
    expect(m.of("inbox_refused")).toEqual([["site_opted_out", "true", "false", "none"]]);
    expect(JSON.stringify(m.points)).not.toContain("acme");
  });

  it("does not use up the token's hourly inbox allowance or the site cap", async () => {
    const { agent_token } = await signup();
    await addOptout("acme.com");
    await create(agent_token, { for: "acme.com" });
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE key LIKE 'inbox:%'").first<number>("n");
    expect(n).toBe(0);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes").first<number>("n")).toBe(0);
  });

  it("leaves inboxes created before the opt-out working until they end", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    await addOptout("acme.com");
    const r = await deliver({ from: "no-reply@acme.com", to: inbox.address, subject: "Your code", text: "Your code is 482913", auth: pass("acme.com") });
    expect(r.rejected).toBeNull();
    const code = await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: agent_token });
    expect(code.json.code).toBe("482913");
  });
});

describe("any_sender inboxes and opted-out senders", () => {
  const code = (token: string, id: string, q = "") => call("GET", `/v2/inboxes/${id}/code?wait=0${q}`, { token });
  const list = (token: string, id: string) => call("GET", `/v2/inboxes/${id}/emails`, { token });
  const send = (to: string, domain: string, text = "Your code is 482913", subject = "Your code") =>
    deliver({ from: `no-reply@login.${domain}`, to, subject, text, auth: pass(`login.${domain}`) });

  it("withholds verified mail from an opted-out site, as off-domain mail is: no code, no subject, a reason", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { any_sender: true })).json;
    await addOptout("acme.com");
    await send(inbox.address, "acme.com");
    const r = await code(agent_token, inbox.inbox_id);
    expect([r.status, r.json.error]).toEqual([409, "ignored_other_domain"]);
    expect(r.json.ignored).toEqual([{ email_id: expect.any(String), from_site: "acme.com", sender_verified: true, reason: "site_opted_out" }]);
    expect(r.json.message).toMatch(/asked not to receive ShellMail addresses/);
    expect(r.text).not.toContain("482913");
    const l = await list(agent_token, inbox.inbox_id);
    expect(l.json.emails[0]).toMatchObject({ withheld: "site_opted_out", sender_site: "acme.com" });
    expect(l.text).not.toMatch(/482913|Your code/);
    // Still withheld with from_domain naming the site.
    expect((await code(agent_token, inbox.inbox_id, "&from_domain=acme.com")).json.code ?? null).toBeNull();
  });

  it("also withholds mail that arrived before the site opted out, and keeps other senders working", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { any_sender: true })).json;
    await send(inbox.address, "acme.com", "Your code is 111111");
    await addOptout("acme.com");
    await send(inbox.address, "other.example", "Your code is 222222");
    const r = await code(agent_token, inbox.inbox_id);
    expect(r.json).toMatchObject({ status: "found", code: "222222" });
    const l = await list(agent_token, inbox.inbox_id);
    expect(l.json.emails.find((e: { sender_site?: string }) => e.sender_site === "acme.com")).toMatchObject({ withheld: "site_opted_out" });
    expect(l.text).not.toContain("111111");
  });

  it("does not hold an opted-out site's mail for the owner, so it raises no held alert or digest", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { any_sender: true })).json;
    await addOptout("acme.com");
    await send(inbox.address, "acme.com", "We did not recognize your device. Verification code: 482913", "Please verify your device");
    const row = await env.DB.prepare("SELECT held_reason FROM messages").first<{ held_reason: string | null }>();
    expect(row!.held_reason).toBeNull();
  });

  it("leaves an inbox created for the site before the opt-out alone", async () => {
    const { agent_token } = await signup();
    const inbox = (await create(agent_token, { for: "acme.com" })).json;
    await addOptout("acme.com");
    await send(inbox.address, "acme.com");
    expect((await code(agent_token, inbox.inbox_id)).json.code).toBe("482913");
  });
});

describe("optoutSite: which domains can be opted out", () => {
  it("takes a registrable domain, a subdomain or a URL, and returns the registrable domain", () => {
    expect(optoutSite("acme.com", env)).toBe("acme.com");
    expect(optoutSite("https://www.Acme.com/x", env)).toBe("acme.com");
    expect(optoutSite("login.acme.co.uk", env)).toBe("acme.co.uk");
    expect(optoutSite("tenant.github.io", env)).toBe("tenant.github.io");
  });

  it("refuses IPs, localhost, special-use names, bare suffixes, ports, credentials and ShellMail's own domains", () => {
    for (const bad of [
      "127.0.0.1", "10.0.0.1", "[::1]", "http://169.254.169.254/latest", "localhost", "foo.localhost", "intranet.internal",
      "printer.local", "acme.test", "x.invalid", "x.example", "1.0.0.127.in-addr.arpa", "abc.onion", "co.uk", "github.io",
      "acme.com:8443", "user:pw@acme.com", "", "   ", 42, null, "a".repeat(300) + ".com", "shellmail.test", "x.shellmail.test",
      "shellmail-try.test",
    ]) {
      expect(optoutSite(bad, env), String(bad)).toBeNull();
    }
  });
});

describe("isPublicIp", () => {
  it("accepts public addresses and refuses private, loopback, link-local, CGNAT, multicast and reserved ones", () => {
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111", "2001:4860:4860::8888"]) expect(isPublicIp(ip), ip).toBe(true);
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1",
      "192.0.0.1", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "240.0.0.1",
      "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1",
      "2001:db8::1", "not-an-ip", "", "1.2.3", "1.2.3.256",
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
  });
});

describe("checkWellKnown", () => {
  it("passes a 200 whose first non-blank line is shellmail-optout, and fetches https on the site itself", async () => {
    const seen = net({ [FILE]: ok("\n  shellmail-optout  \ncontact: abuse desk\n") });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: true });
    const page = seen.find((r) => r.url === FILE)!;
    expect(page.method).toBe("GET");
    expect(page.redirect).toBe("manual");
    expect(page.headers.get("Cookie")).toBeNull();
    expect(page.headers.get("Authorization")).toBeNull();
  });

  it("accepts a byte order mark and upper case", async () => {
    net({ [FILE]: ok("\uFEFFShellMail-Optout\r\n") });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: true });
  });

  it("refuses a page that only mentions the marker (a soft 404 that echoes the path)", async () => {
    net({ [FILE]: ok("<html><body>No page at /.well-known/shellmail-optout</body></html>") });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "wrong_content" });
  });

  it("refuses anything but a 200", async () => {
    for (const status of [201, 204, 404, 500]) {
      vi.restoreAllMocks();
      net({ [FILE]: () => new Response(status === 204 ? null : "shellmail-optout", { status }) });
      expect(await checkWellKnown("acme.com"), String(status)).toEqual({ ok: false, reason: "http_status" });
    }
  });

  it(`refuses a body over ${OPTOUT_MAX_BYTES} bytes, by Content-Length or by what is read`, async () => {
    net({ [FILE]: () => new Response("shellmail-optout\n", { headers: { "Content-Length": "999999" } }) });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "too_large" });
    vi.restoreAllMocks();
    // Streamed with no length: reading stops past the cap.
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(ctl) {
        pulled++;
        ctl.enqueue(new TextEncoder().encode(pulled === 1 ? "shellmail-optout\n" : "x".repeat(1024)));
      },
    });
    net({ [FILE]: () => new Response(endless) });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "too_large" });
    expect(pulled).toBeLessThan(10);
  });

  it("follows a redirect to www. of the same site over https, and nothing else", async () => {
    const WWW = "https://www.acme.com/.well-known/shellmail-optout";
    net({ [FILE]: () => new Response(null, { status: 301, headers: { Location: WWW } }), [WWW]: ok() });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: true });

    for (const location of [
      "https://evil.example.net/.well-known/shellmail-optout",
      "https://acme.com.evil.net/x",
      "http://acme.com/.well-known/shellmail-optout",
      "https://login.acme.com/.well-known/shellmail-optout",
      "https://acme.com:8443/.well-known/shellmail-optout",
      "https://u:p@acme.com/.well-known/shellmail-optout",
      "https://127.0.0.1/",
      "//169.254.169.254/latest/meta-data",
    ]) {
      vi.restoreAllMocks();
      const seen = net({ [FILE]: () => new Response(null, { status: 302, headers: { Location: location } }) });
      expect(await checkWellKnown("acme.com"), location).toEqual({ ok: false, reason: "redirect_refused" });
      expect(seen.filter((r) => !r.url.startsWith(DOH)).map((r) => r.url)).toEqual([FILE]);
    }
  });

  it("follows at most 3 redirects", async () => {
    const hop = (n: number) => `https://acme.com/.well-known/shellmail-optout?hop=${n}`;
    net({
      [FILE]: () => new Response(null, { status: 302, headers: { Location: hop(1) } }),
      [hop(1)]: () => new Response(null, { status: 302, headers: { Location: hop(2) } }),
      [hop(2)]: () => new Response(null, { status: 302, headers: { Location: hop(3) } }),
      [hop(3)]: () => new Response(null, { status: 302, headers: { Location: hop(4) } }),
      [hop(4)]: ok(),
    });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "redirect_refused" });
  });

  it("refuses a site whose name resolves to a private or loopback address, or to nothing, before fetching it", async () => {
    for (const addrs of [["127.0.0.1"], ["10.0.0.5"], ["93.184.216.34", "192.168.0.1"], ["::1"], ["93.184.216.34", "fd00::1"], []]) {
      vi.restoreAllMocks();
      const seen = net({ [FILE]: ok() }, { "acme.com": addrs });
      expect(await checkWellKnown("acme.com"), addrs.join(",")).toEqual({ ok: false, reason: "unsafe_host" });
      expect(seen.some((r) => r.url === FILE)).toBe(false);
    }
  });

  it("checks the address of a redirect's host too", async () => {
    const WWW = "https://www.acme.com/.well-known/shellmail-optout";
    const seen = net(
      { [FILE]: () => new Response(null, { status: 301, headers: { Location: WWW } }), [WWW]: ok() },
      { "acme.com": ["93.184.216.34"], "www.acme.com": ["169.254.169.254"] },
    );
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "unsafe_host" });
    expect(seen.some((r) => r.url === WWW)).toBe(false);
  });

  it("fails closed when DNS-over-HTTPS fails or answers an error", async () => {
    vi.spyOn(optoutNet, "fetch").mockRejectedValue(new TypeError("network"));
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "unsafe_host" });
    vi.restoreAllMocks();
    vi.spyOn(optoutNet, "fetch").mockResolvedValue(Response.json({ Status: 2 }));
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "unsafe_host" });
  });

  it("gives up after 5 seconds in all, passing an abort signal to every request", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const signals: AbortSignal[] = [];
      net({
        [FILE]: (req) => {
          signals.push(req.signal);
          return new Promise<Response>((_, reject) => req.signal.addEventListener("abort", () => reject(req.signal.reason)));
        },
      });
      const result = checkWellKnown("acme.com");
      await vi.advanceTimersByTimeAsync(5_001);
      expect(await result).toEqual({ ok: false, reason: "unreachable" });
      expect(signals[0]!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a network failure as unreachable", async () => {
    net({ [FILE]: () => Promise.reject(new TypeError("connection refused")) });
    expect(await checkWellKnown("acme.com")).toEqual({ ok: false, reason: "unreachable" });
  });
});

describe("POST /v2/optout", () => {
  it("records a verified opt-out (201), after which inboxes for the site are refused", async () => {
    net({ [FILE]: ok() });
    const m = captureMetrics();
    const r = await optout("https://www.acme.com/");
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: "opted_out", domain: "acme.com", source: "well_known" });
    expect(Date.parse(r.json.since)).not.toBeNaN();
    const row = await env.DB.prepare("SELECT site, source FROM site_optouts").first();
    expect(row).toEqual({ site: "acme.com", source: "well_known" });
    expect(m.of("site_optout")).toEqual([["recorded"]]);

    const { agent_token } = await signup();
    expect((await create(agent_token, { for: "acme.com" })).json.error).toBe("site_opted_out");
  });

  it("answers 200 without fetching anything when the site is already opted out", async () => {
    await addOptout("acme.com", "manual");
    const spy = vi.spyOn(optoutNet, "fetch");
    const r = await optout("acme.com");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: "opted_out", domain: "acme.com", source: "manual" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 422 optout_not_verified with the reason and how to publish the file", async () => {
    net({ [FILE]: () => new Response("nope", { status: 404 }) });
    const r = await optout("acme.com");
    expect(r.status).toBe(422);
    expect(Object.keys(r.json).sort()).toEqual(["error", "message", "next_step", "reason"]);
    expect(r.json.error).toBe("optout_not_verified");
    expect(r.json.reason).toBe("http_status");
    expect(r.json.next_step).toContain("https://acme.com/.well-known/shellmail-optout");
    expect(r.json.next_step).toContain("shellmail-optout");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM site_optouts").first<number>("n")).toBe(0);
  });

  it("refuses an unusable domain with 400 invalid_domain, fetching nothing", async () => {
    const spy = vi.spyOn(optoutNet, "fetch");
    for (const d of ["127.0.0.1", "localhost", "co.uk", "x.internal", 5, undefined]) {
      const r = await optout(d);
      expect(r.status, String(d)).toBe(400);
      expect(r.json.error).toBe("invalid_domain");
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it("limits each requester to 10 checks an hour", async () => {
    net({ [FILE]: () => new Response("nope", { status: 404 }) });
    for (let i = 0; i < 10; i++) expect((await optout(`acme.com`, "198.51.100.7")).status).toBe(422);
    const r = await optout("acme.com", "198.51.100.7");
    expect(r.status).toBe(429);
    expect(r.json.error).toBe("rate_limited");
    // Someone else is not held up by it, except for the per-site limit below.
    expect((await optout("other.com", "198.51.100.8")).status).not.toBe(429);
  });

  it("checks one site at most 20 times an hour, whoever asks, so it can't be used to hammer a site", async () => {
    net({ [FILE]: () => new Response("nope", { status: 404 }) });
    for (let i = 0; i < 20; i++) expect((await optout("acme.com", `198.51.100.${i + 1}`)).status).toBe(422);
    const r = await optout("acme.com", "198.51.100.99");
    expect(r.status).toBe(429);
  });
});
