// test/export-back.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { EXPORT_QUERIES, buildExportBack, fill } from "../scripts/lib/export-back";
import { rawEmail } from "./helpers";

const templates = {
  mail_insert: "INSERT INTO mail (id, addr, subj, body) VALUES (:id, :address, :subject, :body_text)",
  delete_mail: "DELETE FROM mail WHERE id = :v1_id",
  delete_address: "DELETE FROM addrs WHERE addr = :address",
};
const raw = (text: string) => new TextEncoder().encode(rawEmail({ from: "a@b.com", to: "x@shellmail.ai", subject: "S", text })).buffer as ArrayBuffer;
const base = { from_address: "a@b.com", from_name: null, subject: "S", received_at: "2026-12-29T00:00:00.000Z", otp_code: null, otp_link: null };

describe("export-back", () => {
  it("fills named parameters and refuses unknown ones", () => {
    expect(fill("SELECT :a, :b", { a: "it's", b: null })).toBe("SELECT 'it''s', NULL;");
    expect(() => fill("SELECT :nope", {})).toThrow("unknown parameter :nope");
  });

  it("writes the deletions users made, then post-cutover mail with its parsed body", async () => {
    const { sql, report } = await buildExportBack(
      {
        mail: [{ id: "em_1", address: "x@shellmail.ai", ...base, raw: raw("hello v1") }, { id: "em_2", address: "x@shellmail.ai", ...base, raw: null }],
        sent: [{ id: "snt_1", address: "x@shellmail.ai", to_address: "u@e.com", subject: "s", body_text: "b", body_html: null, created_at: "t", message_id_header: "<m>" }],
        deletions: [{ kind: "mail", ref: "abc" }, { kind: "address", ref: "y@shellmail.ai" }],
      },
      templates,
    );
    // Deletions first: a statement that fails further on cannot keep a deleted address alive in v1.
    expect(sql.slice(0, 2)).toEqual(["DELETE FROM mail WHERE id = 'abc';", "DELETE FROM addrs WHERE addr = 'y@shellmail.ai';"]);
    expect(sql[2]).toMatch(/^INSERT INTO mail \(id, addr, subj, body\) VALUES \('em_1', 'x@shellmail.ai', 'S', 'hello v1\s*'\);$/);
    expect(sql[3]).toContain("NULL);");
    expect(report).toEqual({ tokens_disabled: 0, mail: 2, mail_without_body: 1, sent: 0, deletions: 2, bodies_cut: 0, skipped_templates: ["sent_insert"] });
  });

  it("disables in v1 every token v2 revoked, replaced, lowered or suspended, and lists those addresses", async () => {
    const state = (address: string, o: object = {}) => ({ address, revoked_at: null, v2_changed_at: null, send_suspended_at: null, profile: "full", ...o });
    const tokens = [
      state("same@shellmail.ai"),
      state("revoked@shellmail.ai", { revoked_at: "t" }),
      state("lowered@shellmail.ai", { profile: "sandbox", v2_changed_at: "t" }),
      state("suspended@shellmail.ai", { send_suspended_at: "t" }),
      state("gone@shellmail.ai", { profile: null }),
      state("deleted@shellmail.ai", { revoked_at: "t" }),
    ];
    const input = { mail: [], sent: [], deletions: [{ kind: "address", ref: "deleted@shellmail.ai" }], tokens };
    await expect(buildExportBack(input, templates)).rejects.toThrow(/disable_token is required/);
    const { sql, mustRecover, report } = await buildExportBack(input, { ...templates, disable_token: "UPDATE addrs SET token = 'off' WHERE addr = :address" });
    expect(mustRecover).toEqual(["revoked@shellmail.ai", "lowered@shellmail.ai", "suspended@shellmail.ai", "gone@shellmail.ai"]);
    expect(sql.slice(0, 4)).toEqual(mustRecover.map((a) => `UPDATE addrs SET token = 'off' WHERE addr = '${a}';`));
    // A deleted address is deleted, not disabled.
    expect(sql[4]).toBe("DELETE FROM addrs WHERE addr = 'deleted@shellmail.ai';");
    expect(report.tokens_disabled).toBe(4);
  });

  it("skips disabling a deleted address's token only when delete_address will delete it; otherwise refuses", async () => {
    const input = {
      mail: [], sent: [], deletions: [{ kind: "address", ref: "gone@shellmail.ai" }],
      tokens: [{ address: "gone@shellmail.ai", revoked_at: "t", v2_changed_at: "t", send_suspended_at: null, profile: "full" }],
    };
    const noDelete = { mail_insert: templates.mail_insert, disable_token: "UPDATE a SET t = 'x' WHERE addr = :address" };
    await expect(buildExportBack(input, noDelete)).rejects.toThrow(/delete_address is required/);
    const { sql, mustRecover } = await buildExportBack(input, { ...noDelete, delete_address: templates.delete_address });
    expect(sql).toEqual(["DELETE FROM addrs WHERE addr = 'gone@shellmail.ai';"]);
    expect(mustRecover).toEqual([]);
  });

  const sentTemplate = "INSERT INTO sent (id, addr, body, html) VALUES (:id, :address, :body_text, :body_html)";
  const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

  it("keeps every statement under D1's 100 KB, cutting the body of a huge mail and counting it", async () => {
    const big = "漢".repeat(60_000); // 180 KB of UTF-8
    const { sql, report } = await buildExportBack(
      {
        mail: [{ id: "em_1", address: "x@shellmail.ai", ...base, raw: raw(big) }],
        sent: [{ id: "snt_1", address: "x@shellmail.ai", to_address: "u@e.com", subject: "s", body_text: "b".repeat(50_000), body_html: `<p>${"h".repeat(60_000)}</p>`, created_at: "t", message_id_header: "<m>" }],
        deletions: [],
      },
      { ...templates, sent_insert: sentTemplate },
    );
    for (const s of sql) expect(bytes(s)).toBeLessThan(100_000);
    expect(report.bodies_cut).toBe(2);
    // The sent mail keeps its whole text; only the HTML goes.
    expect(sql[1]).toContain(`'${"b".repeat(50_000)}', NULL);`);
  });

  it("exports no mail or sent mail for an address deleted in v2", async () => {
    const { sql } = await buildExportBack(
      {
        mail: [{ id: "em_1", address: "gone@shellmail.ai", ...base, raw: null }],
        sent: [{ id: "snt_1", address: "gone@shellmail.ai", to_address: "u@e.com", subject: "s", body_text: "b", body_html: null, created_at: "t", message_id_header: "<m>" }],
        deletions: [{ kind: "address", ref: "gone@shellmail.ai" }],
      },
      { ...templates, sent_insert: sentTemplate },
    );
    expect(sql).toEqual(["DELETE FROM addrs WHERE addr = 'gone@shellmail.ai';"]);
  });

  it("lists a migrated address deleted through the v2 API, or still being purged, as deleted, once", async () => {
    await env.DB.prepare("INSERT INTO owners (id, email, owner_key_hash, created_at) VALUES ('own_x', 'o@example.com', 'h', '2026-12-01')").run();
    const inbox = (id: string, address: string, o: { deleted?: string; expires?: string; origin?: string } = {}) =>
      env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, keep, origin, created_at, deleted_at, expires_at) VALUES (?, 'own_x', ?, 1, ?, '2026-12-01', ?, ?)")
        .bind(id, address, o.origin ?? "v1", o.deleted ?? null, o.expires ?? null).run();
    await inbox("ibx_a", "a@shellmail.ai", { deleted: "2026-12-29T02:00:00.000Z" });
    await inbox("ibx_b", "b@shellmail.ai", { expires: "2026-12-29T03:00:00.000Z" });
    await inbox("ibx_c", "c@shellmail.ai", { deleted: "2026-12-29T01:00:00.000Z" });
    await inbox("ibx_d", "d@shellmail.ai");
    await inbox("ibx_e", "e@shellmail.test", { deleted: "2026-12-29T01:00:00.000Z", origin: "v2" });
    await env.DB.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('address', 'c@shellmail.ai', '2026-12-29T00:30:00.000Z'), ('mail', 'm9', '2026-12-29T04:00:00.000Z')").run();
    const rows = (await env.DB.prepare(EXPORT_QUERIES.deletions).all()).results;
    expect(rows).toEqual([
      { kind: "address", ref: "c@shellmail.ai" }, { kind: "address", ref: "a@shellmail.ai" }, { kind: "address", ref: "b@shellmail.ai" }, { kind: "mail", ref: "m9" },
    ]);
  });
});
