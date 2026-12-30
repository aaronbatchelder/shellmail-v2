// test/trust-pages.test.ts — /abuse, /.well-known/security.txt, /domains, /agents.md, /llms.txt.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { mailDomains, prefersHtml } from "../src/api/trust";

async function get(path: string, opts: { accept?: string; env?: Partial<Cloudflare.Env>; origin?: string } = {}) {
  const headers: Record<string, string> = opts.accept ? { Accept: opts.accept } : {};
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${opts.origin ?? "https://shellmail.test"}${path}`, { headers }), { ...env, ...opts.env }, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, type: res.headers.get("Content-Type") ?? "", text: await res.text(), headers: res.headers };
}

const BROWSER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const FORBIDDEN = /injection-proof|can'?t be turned against you|cannot be turned against you/i;

describe("GET /abuse", () => {
  it("is an indexable HTML page with the abuse contact on DOMAIN", async () => {
    const r = await get("/abuse");
    expect(r.status).toBe(200);
    expect(r.type).toMatch(/^text\/html/);
    expect(r.text).toContain("mailto:abuse@shellmail.test");
    expect(r.text).toContain("receive-only");
    expect(r.text).toContain('href="/domains"');
    expect(r.text).toContain("/.well-known/shellmail-optout");
    expect(r.text).not.toMatch(/coming soon|not built yet/i);
    expect(r.text).not.toContain("noindex");
    expect(r.text).not.toMatch(/<script\b/);
    expect(r.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=3600");
  });

  it("describes the opt-out: the file, its first line, the request to send and what it covers", async () => {
    const r = await get("/abuse");
    expect(r.text).toContain("https://your-site.example/.well-known/shellmail-optout");
    expect(r.text).toContain("<pre>shellmail-optout</pre>");
    expect(r.text).toContain("curl -X POST https://shellmail.test/v2/optout");
    expect(r.text).toContain("at most 4 KB");
    expect(r.text).toMatch(/created for the site before the opt-out keep working/);
    expect(r.text).toContain("mailto:abuse@shellmail.test");
  });

  it("says what happens to a report and what to include", async () => {
    const r = await get("/abuse");
    for (const s of ["the ShellMail address", "when it happened", "which account created the inbox", "disable the inbox", "block the account"]) {
      expect(r.text).toContain(s);
    }
  });

  it("uses CONTACT_DOMAIN and the configured caps", async () => {
    const r = await get("/abuse", { env: { CONTACT_DOMAIN: "Ops.Example.org", SITE_INBOX_CAP: "4", SITE_INBOX_WINDOW_DAYS: "14", LIVE_INBOX_CAP: "7" } });
    expect(r.text).toContain("mailto:abuse@ops.example.org");
    expect(r.text).not.toContain("abuse@shellmail.test");
    expect(r.text).toContain("at most 4 inboxes for the same site in any 14 days");
    expect(r.text).toContain("at most 7 live inboxes");
  });

  it("ignores a CONTACT_DOMAIN that is not a host name, and escapes config", async () => {
    const r = await get("/abuse", { env: { CONTACT_DOMAIN: "<b>x</b>" } });
    expect(r.text).toContain("mailto:abuse@shellmail.test");
    expect(r.text).not.toContain("<b>x</b>");
  });
});

describe("GET /.well-known/security.txt", () => {
  it("is RFC 9116 plain text", async () => {
    const r = await get("/.well-known/security.txt");
    expect(r.status).toBe(200);
    expect(r.type).toBe("text/plain; charset=utf-8");
    const fields = r.text.trim().split("\n").map((l) => l.split(": ")[0]);
    expect(fields).toEqual(["Contact", "Contact", "Expires", "Preferred-Languages", "Canonical"]);
    expect(r.text).toContain("Contact: mailto:security@shellmail.test\n");
    expect(r.text).toContain("Contact: https://github.com/aaronbatchelder/shellmail-v2/security/advisories/new\n");
    expect(r.text).toContain("Preferred-Languages: en\n");
    expect(r.text).toContain("Canonical: https://shellmail.test/.well-known/security.txt\n");
  });

  it("expires about a year from now, within the RFC's one-year limit", async () => {
    const r = await get("/.well-known/security.txt");
    const expires = /^Expires: (\S+)$/m.exec(r.text)![1]!;
    expect(expires).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    const days = (Date.parse(expires) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(363);
    expect(days).toBeLessThanOrEqual(365);
  });

  it("follows CONTACT_DOMAIN and the request's origin", async () => {
    const r = await get("/.well-known/security.txt", { env: { CONTACT_DOMAIN: "example.org" }, origin: "https://mail.example.net" });
    expect(r.text).toContain("Contact: mailto:security@example.org\n");
    expect(r.text).toContain("Canonical: https://mail.example.net/.well-known/security.txt\n");
  });
});

describe("GET /domains", () => {
  it("answers JSON by default: DOMAIN, then the demo TRY_DOMAIN", async () => {
    const r = await get("/domains");
    expect(r.status).toBe(200);
    expect(r.type).toMatch(/^application\/json/);
    expect(JSON.parse(r.text)).toEqual({ domains: ["shellmail.test", "shellmail-try.test"] });
    expect(r.headers.get("Vary")).toBe("Accept");
  });

  it("answers JSON to curl and fetch() defaults, and when JSON is preferred", async () => {
    for (const accept of ["*/*", "application/json", "application/json, text/html;q=0.5", "text/html;q=0.5, */*"]) {
      expect((await get("/domains", { accept })).type, accept).toMatch(/^application\/json/);
    }
  });

  it("answers a small HTML page to a browser", async () => {
    const r = await get("/domains", { accept: BROWSER });
    expect(r.status).toBe(200);
    expect(r.type).toMatch(/^text\/html/);
    expect(r.text).toContain("<code>shellmail.test</code>");
    expect(r.text).toContain("<code>shellmail-try.test</code>");
    expect(r.text).toContain('href="/abuse"');
  });

  it("adds EXTRA_MAIL_DOMAINS, drops malformed and duplicate entries, and leaves out an unused TRY_DOMAIN", async () => {
    const extra = " old.example ,Shellmail.test,, not a domain,<x>.com,second.example. ";
    const r = await get("/domains", { env: { EXTRA_MAIL_DOMAINS: extra, TRY_DOMAIN: "" } });
    expect(JSON.parse(r.text)).toEqual({ domains: ["shellmail.test", "old.example", "second.example"] });
    expect(mailDomains({ ...env, TRY_DOMAIN: undefined, EXTRA_MAIL_DOMAINS: undefined })).toEqual(["shellmail.test"]);
  });
});

describe("prefersHtml", () => {
  it.each([
    [undefined, false],
    ["", false],
    ["*/*", false],
    ["text/html", true],
    [BROWSER, true],
    ["text/*", true],
    ["application/json, text/html", false],
    ["text/html, application/json;q=0.9", true],
    ["text/html;q=0", false],
  ])("%s -> %s", (accept, html) => {
    expect(prefersHtml(accept)).toBe(html);
  });
});

describe.each([
  ["/agents.md", "text/markdown; charset=utf-8"],
  ["/llms.txt", "text/plain; charset=utf-8"],
])("GET %s", (path, type) => {
  it("is the agent guide with this server's values", async () => {
    const r = await get(path);
    expect(r.status).toBe(200);
    expect(r.type).toBe(type);
    expect(r.text.startsWith("# ShellMail\n")).toBe(true);
    expect(r.text).toContain("Server: https://shellmail.test");
    expect(r.text).toContain("`shellmail.test`");
    expect(r.text).toContain("claude mcp add shellmail --scope user -e SHELLMAIL_API_URL=https://shellmail.test -- node");
    expect(r.text).toContain("https://shellmail.test/go/<token>");
    for (const s of ["create_inbox", "wait_for_code", "wait_for_approval", "`for`", "next_step", "held_for_owner", "arrived_unrequested"]) {
      expect(r.text).toContain(s);
    }
    expect(r.text).toContain("at most 2 inboxes for the same site\n  in any 30 days");
    expect(r.text).toContain("10 live inboxes");
    expect(r.text).toContain("within 15 minutes");
    expect(r.text).not.toMatch(FORBIDDEN);
  });

  it("follows the configured caps, grace window and origin", async () => {
    const r = await get(path, {
      env: { SITE_INBOX_CAP: "3", SITE_INBOX_WINDOW_DAYS: "7", LIVE_INBOX_CAP: "25", CODE_GRACE_MINUTES: "30" },
      origin: "https://mail.example.net",
    });
    expect(r.text).toContain("at most 3 inboxes for the same site\n  in any 7 days");
    expect(r.text).toContain("25 live inboxes");
    expect(r.text).toContain("within 30 minutes");
    expect(r.text).toContain("SHELLMAIL_API_URL=https://mail.example.net");
    expect(r.text).not.toContain("shellmail.test/");
  });
});
