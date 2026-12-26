import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_INBOX_MESSAGES, MAX_INBOX_MESSAGES_PER_HOUR, MAX_MESSAGE_BYTES } from "../src/inbound/handler";
import { deliver, deliverRaw, pass, rawEmail, unparsable } from "./helpers";

async function makeInbox(opts: { forDomain?: string | null; expiresAt?: string | null; deletedAt?: string; settings?: object } = {}) {
  const address = `t${crypto.randomUUID().slice(0, 8)}@shellmail.test`;
  await env.DB.prepare("INSERT OR IGNORE INTO owners (id, email, owner_key_hash, settings_json, created_at) VALUES ('own_i', 'i@example.com', 'h', ?, '2026-01-01')")
    .bind(opts.settings ? JSON.stringify(opts.settings) : null).run();
  await env.DB.prepare("INSERT INTO inboxes (id, owner_id, created_by_token, address, for_domain, expires_at, deleted_at, created_at) VALUES (?, 'own_i', 'tok_i', ?, ?, ?, ?, '2026-01-01')")
    .bind(`ibx_${address}`, address, opts.forDomain ?? null, opts.expiresAt === undefined ? "2999-01-01T00:00:00.000Z" : opts.expiresAt, opts.deletedAt ?? null).run();
  return { id: `ibx_${address}`, address };
}

const message = (inboxId: string) => env.DB.prepare("SELECT * FROM messages WHERE inbox_id = ?").bind(inboxId).first<any>();
const extractions = async (messageId: string) =>
  (await env.DB.prepare("SELECT kind, value, ignored_reason FROM extractions WHERE message_id = ? ORDER BY kind, rank DESC").bind(messageId).all<any>()).results;
const count = async (table: "messages" | "extractions" | "audit_log") =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const stored = async () => (await env.MAIL.list()).objects.map((o) => o.key);

// Every console line written during a test.
function captureLogs() {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.map(String).join(" ")));
  }
  return lines;
}

// Nested past postal-mime's limit of 256 levels, so parseEmail throws.
afterEach(() => vi.restoreAllMocks());

describe("inbound rejection", () => {
  it.each([
    ["unknown", async () => "nobody@shellmail.test"],
    ["expired", async () => (await makeInbox({ expiresAt: "2000-01-01T00:00:00.000Z" })).address],
    ["deleted", async () => (await makeInbox({ deletedAt: "2026-01-02T00:00:00.000Z" })).address],
  ])("rejects mail for an %s address without reading it", async (_name, address) => {
    const logs = captureLogs();
    const to = await address();
    const r = await deliverRaw(to, rawEmail({ from: "a@acme.com", to, subject: "secret subject", text: "y" }));
    expect(r.rejected).toBe("Address not accepted");
    expect(r.read).toBe(false);
    expect(await count("messages")).toBe(0);
    expect(await count("audit_log")).toBe(0);
    expect(await stored()).toEqual([]);
    expect(logs.join("\n")).toContain("shellmail.test");
    expect(logs.join("\n")).not.toContain(to.split("@")[0]);
    expect(logs.join("\n")).not.toContain("secret");
  });

  it("rejects oversized mail without reading it", async () => {
    const inbox = await makeInbox();
    const r = await deliverRaw(inbox.address, "Subject: x\r\n\r\ny", { rawSize: MAX_MESSAGE_BYTES + 1 });
    // Same answer as an unknown address, so size can't be used to probe which addresses exist.
    expect(r.rejected).toBe("Address not accepted");
    expect(r.read).toBe(false);
    expect(await count("messages")).toBe(0);
    expect(await stored()).toEqual([]);
  });
});

describe("inbound pipeline", () => {
  it("stores raw mail, a verified summary, the code and the site links", async () => {
    const inbox = await makeInbox({ forDomain: "acme-cloud.io" });
    const r = await deliver({
      from: "no-reply@acme-cloud.io",
      fromName: "Acme Cloud",
      to: inbox.address.toUpperCase(),
      subject: "Verify your email",
      auth: pass("acme-cloud.io"),
      html: `<p>Your verification code is <b>482913</b></p><span style="display:none">code 111111</span><a href="https://acme-cloud.io/verify?t=abc">Verify</a><a href="https://evil.io/x">x</a>`,
    });
    expect(r.rejected).toBeNull();

    const m = await message(inbox.id);
    expect(m.sender_domain).toBe("acme-cloud.io");
    expect(m.sender_verified).toBe(1);
    expect(m.from_name).toBe("Acme Cloud");
    expect(JSON.parse(m.flags_json)).toEqual(["hidden_text_removed"]);
    expect(await (await env.MAIL.get(m.r2_key))!.text()).toContain("482913");

    const ex = await extractions(m.id);
    expect(ex.filter((e) => e.kind === "code").map((e) => e.value)).toEqual(["482913"]);
    expect(ex.filter((e) => e.kind === "link" && !e.ignored_reason).map((e) => e.value)).toEqual(["https://acme-cloud.io/verify?t=abc"]);
    expect(ex.find((e) => e.value === "https://evil.io/x")?.ignored_reason).toBe("other_domain");
  });

  it("writes one audit row with no content", async () => {
    const logs = captureLogs();
    const inbox = await makeInbox();
    await deliver({ from: "a@acme.com", fromName: "Secret Name", to: inbox.address, subject: "secret subject", text: "Your code is 482913", auth: pass("acme.com") });
    const m = await message(inbox.id);
    const rows = (await env.DB.prepare("SELECT * FROM audit_log").all<any>()).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ owner_id: "own_i", token_id: null, action: "email.received", target: m.id, result: "ok" });
    expect(JSON.parse(rows[0].detail_json)).toEqual({ sender_site: "acme.com", sender_verified: true, flags: [] });
    expect(logs.join("\n")).not.toMatch(/secret|482913/i);
  });

  it("marks forged senders as unverified", async () => {
    const inbox = await makeInbox();
    await deliver({ from: "no-reply@acme-cloud.io", to: inbox.address, subject: "Verify", text: "code 482913", auth: "mx.test; dkim=fail header.d=acme-cloud.io; dmarc=fail header.from=acme-cloud.io" });
    const m = await message(inbox.id);
    expect(m.sender_verified).toBe(0);
    expect(JSON.parse(m.flags_json)).toContain("sender_unverified");
  });

  it("prefers the HTML part over text/plain", async () => {
    const inbox = await makeInbox();
    await deliverRaw(inbox.address, [
      "From: <a@acme.com>", `To: <${inbox.address}>`, "Subject: hello", "MIME-Version: 1.0",
      "Content-Type: multipart/alternative; boundary=b", "",
      "--b", "Content-Type: text/plain", "", "Your code is 111111",
      "--b", "Content-Type: text/html", "", "<p>Your code is 222222</p>",
      "--b--", "",
    ].join("\r\n"));
    const m = await message(inbox.id);
    expect((await extractions(m.id)).map((e) => e.value)).toEqual(["222222"]);
  });

  it("extracts nothing and flags the message when the HTML can't be parsed", async () => {
    const inbox = await makeInbox();
    await deliverRaw(inbox.address, [
      "From: <a@acme.com>", `To: <${inbox.address}>`, "Subject: Your code is 333333", "MIME-Version: 1.0",
      "Content-Type: multipart/alternative; boundary=b", "",
      "--b", "Content-Type: text/plain", "", "Your code is 111111 https://acme.com/verify",
      "--b", "Content-Type: text/html", "", `<p>Your code is 222222</p>${"<div>".repeat(20_000)}`,
      "--b--", "",
    ].join("\r\n"));
    const m = await message(inbox.id);
    expect(JSON.parse(m.flags_json)).toContain("html_unparsed");
    expect(await extractions(m.id)).toEqual([]);
  });

  it("records style-rule hiding in auth_json only", async () => {
    const inbox = await makeInbox();
    await deliver({ from: "a@acme.com", to: inbox.address, subject: "hi", auth: pass("acme.com"), html: "<style>.x{display:none}</style><p>hello</p>" });
    const m = await message(inbox.id);
    expect(JSON.parse(m.auth_json)).toMatchObject({ trusted: true, style_rules_hide: true });
    expect(JSON.parse(m.flags_json)).toEqual([]);
  });

  it("stores an unparsable message with no content and keeps the raw", async () => {
    const logs = captureLogs();
    const inbox = await makeInbox();
    const r = await deliverRaw(inbox.address, unparsable(inbox.address));
    expect(r.rejected).toBeNull();
    const m = await message(inbox.id);
    expect(JSON.parse(m.flags_json)).toEqual(["unparsed", "sender_unverified"]);
    expect(m).toMatchObject({ subject: null, from_name: null, from_address: null, sender_domain: null, sender_verified: 0, body_retained: 1 });
    expect(await stored()).toEqual([m.r2_key]);
    expect(await count("extractions")).toBe(0);
    expect(await count("audit_log")).toBe(1);
    expect(logs.join("\n")).toContain("email_parse_failed");
    expect(logs.join("\n")).not.toMatch(/secret|482913/i);
  });

  it("fails closed, under its own log key, when processing a parsed message throws", async () => {
    const logs = captureLogs();
    vi.spyOn(HTMLRewriter.prototype, "on").mockImplementation(() => {
      throw new RangeError("secret 482913");
    });
    const inbox = await makeInbox();
    const r = await deliver({ from: "a@acme.com", to: inbox.address, subject: "secret subject", html: "<p>Your code is 482913</p>", auth: pass("acme.com") });
    expect(r.rejected).toBeNull();
    const m = await message(inbox.id);
    expect(JSON.parse(m.flags_json)).toEqual(["unparsed", "sender_unverified"]);
    expect(m).toMatchObject({ subject: null, sender_verified: 0 });
    expect(await count("extractions")).toBe(0);
    expect(logs.join("\n")).toContain("email_summarize_failed");
    expect(logs.join("\n")).not.toContain("email_parse_failed");
    expect(logs.join("\n")).not.toMatch(/secret|482913/i);
  });

  it("never writes the body to R2 when the owner discards bodies", async () => {
    const put = vi.spyOn(env.MAIL, "put");
    const inbox = await makeInbox({ settings: { discard_bodies: true } });
    await deliver({ from: "a@acme.com", to: inbox.address, subject: "Your code", text: "Your code is 482913", auth: pass("acme.com") });
    const m = await message(inbox.id);
    expect(m.body_retained).toBe(0);
    expect(m.r2_key).toBeNull();
    expect(await stored()).toEqual([]);
    expect((await extractions(m.id)).map((e) => e.value)).toEqual(["482913"]);
    expect(put).not.toHaveBeenCalled();
  });

  it("discards an unparsable body too when the owner asks", async () => {
    captureLogs();
    const put = vi.spyOn(env.MAIL, "put");
    const inbox = await makeInbox({ settings: { discard_bodies: true } });
    await deliverRaw(inbox.address, unparsable(inbox.address));
    expect(await message(inbox.id)).toMatchObject({ r2_key: null, body_retained: 0 });
    expect(put).not.toHaveBeenCalled();
  });

  it("truncates the subject and sender name", async () => {
    const inbox = await makeInbox();
    await deliver({ from: "a@acme.com", fromName: "n".repeat(500), to: inbox.address, subject: "s".repeat(500), text: "y" });
    const m = await message(inbox.id);
    expect(m.subject).toBe("s".repeat(300));
    expect(m.from_name).toBe("n".repeat(120));
  });

  it("caps the links stored for one message", async () => {
    const inbox = await makeInbox();
    const urls = (host: string) => Array.from({ length: 200 }, (_, i) => `https://${host}/p${i}`);
    const long = `https://acme.com/verify?t=${"a".repeat(5000)}`;
    await deliver({ from: "a@acme.com", to: inbox.address, subject: "links", text: [long, ...urls("acme.com"), ...urls("evil.io")].join("\n") });
    const ex = await extractions((await message(inbox.id)).id);
    expect(ex.filter((e) => !e.ignored_reason)).toHaveLength(20);
    expect(ex.filter((e) => e.ignored_reason)).toHaveLength(20);
    expect(ex.some((e) => e.value === long)).toBe(false);
  });
});

// Transient failures must escape the handler: Cloudflare then answers 4xx and the sender retries.
describe("inbound storage failures", () => {
  const send = (to: string) => deliver({ from: "a@acme.com", to, subject: "secret subject", text: "Your code is 482913", auth: pass("acme.com") });

  it.each(["messages", "extractions"])("throws and leaves no orphan when the %s insert fails", async (table) => {
    const logs = captureLogs();
    const inbox = await makeInbox();
    await env.DB.prepare(`CREATE TRIGGER fail_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'boom'); END`).run();
    await expect(send(inbox.address)).rejects.toThrow(/^inbound_transient_failure: /);
    expect(await stored()).toEqual([]);
    expect(await count("messages")).toBe(0);
    expect(await count("audit_log")).toBe(0);
    expect(logs.join("\n")).toContain("email_store_failed");
    expect(logs.join("\n")).not.toMatch(/secret|482913|boom/i);
  });

  it("throws the original error even if the cleanup delete also fails", async () => {
    const logs = captureLogs();
    const inbox = await makeInbox();
    await env.DB.prepare("CREATE TRIGGER fail_insert BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'boom'); END").run();
    vi.spyOn(env.MAIL, "delete").mockRejectedValue(new Error("r2 down"));
    await expect(send(inbox.address)).rejects.toThrow(/^inbound_transient_failure: /);
    expect(logs.join("\n")).toContain("email_orphan");
  });

  it("throws and stores no row when R2 is down", async () => {
    captureLogs();
    const inbox = await makeInbox();
    vi.spyOn(env.MAIL, "put").mockRejectedValue(new Error("r2 down"));
    await expect(send(inbox.address)).rejects.toThrow(/^inbound_transient_failure: /);
    expect(await count("messages")).toBe(0);
  });

  it("throws when the inbox lookup fails", async () => {
    captureLogs();
    const inbox = await makeInbox();
    await env.DB.prepare("ALTER TABLE owners RENAME COLUMN settings_json TO gone").run();
    await expect(send(inbox.address)).rejects.toThrow();
    expect(await stored()).toEqual([]);
  });
});

describe("per-inbox cap", () => {
  // Rows only: what the cap counts is messages held and when they arrived.
  const fill = (inboxId: string, n: number, ageMs: number) =>
    env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2) " +
        "INSERT INTO messages (id, inbox_id, received_at) SELECT 'em_fill_' || ?1 || '_' || ?3 || '_' || i, ?1, ?3 FROM n",
    ).bind(inboxId, n, new Date(Date.now() - ageMs).toISOString()).run();
  const send = (to: string) => deliverRaw(to, rawEmail({ from: "a@acme.com", to, subject: "secret subject", text: "Your code is 482913" }));
  const held = async (inboxId: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE inbox_id = ?").bind(inboxId).first<{ n: number }>())!.n;
  const HOURS = 3_600_000;

  it.each([
    ["full", MAX_INBOX_MESSAGES, 2 * HOURS],
    ["receiving too fast", MAX_INBOX_MESSAGES_PER_HOUR, 60_000],
  ])("rejects mail for an inbox that is %s, without reading it", async (_name, n, age) => {
    const logs = captureLogs();
    const inbox = await makeInbox();
    await fill(inbox.id, n, age);
    const r = await send(inbox.address);
    expect(r).toEqual({ rejected: "Address not accepted", read: false });
    expect(await held(inbox.id)).toBe(n);
    expect(await stored()).toEqual([]);
    expect(logs.join("\n")).toContain("email_rejected");
    expect(logs.join("\n")).not.toContain(inbox.address.split("@")[0]);
    expect(logs.join("\n")).not.toContain("secret");
  });

  it("accepts the last message under each limit, and other inboxes are unaffected", async () => {
    expect([MAX_INBOX_MESSAGES, MAX_INBOX_MESSAGES_PER_HOUR]).toEqual([500, 100]);
    const nearlyFull = await makeInbox();
    await fill(nearlyFull.id, MAX_INBOX_MESSAGES - 1, 2 * HOURS);
    expect((await send(nearlyFull.address)).rejected).toBeNull();
    expect((await send(nearlyFull.address)).rejected).toBe("Address not accepted");

    const busy = await makeInbox();
    await fill(busy.id, MAX_INBOX_MESSAGES_PER_HOUR - 1, 60_000);
    // Older than an hour: not part of the hourly count.
    await fill(busy.id, MAX_INBOX_MESSAGES_PER_HOUR, 2 * HOURS);
    expect((await send(busy.address)).rejected).toBeNull();
    expect((await send(busy.address)).rejected).toBe("Address not accepted");

    const normal = await makeInbox();
    expect((await send(normal.address)).rejected).toBeNull();
    expect(await held(normal.id)).toBe(1);
  });
});
