// test/export-back.test.ts
import { describe, expect, it } from "vitest";
import { buildExportBack, fill } from "../scripts/lib/export-back";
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

  it("writes post-cutover mail with its parsed body, then the deletions users made", async () => {
    const { sql, report } = await buildExportBack(
      {
        mail: [{ id: "em_1", address: "x@shellmail.ai", ...base, raw: raw("hello v1") }, { id: "em_2", address: "x@shellmail.ai", ...base, raw: null }],
        sent: [{ id: "snt_1", address: "x@shellmail.ai", to_address: "u@e.com", subject: "s", body_text: "b", body_html: null, created_at: "t", message_id_header: "<m>" }],
        deletions: [{ kind: "mail", ref: "abc" }, { kind: "address", ref: "y@shellmail.ai" }],
      },
      templates,
    );
    expect(sql[0]).toMatch(/^INSERT INTO mail \(id, addr, subj, body\) VALUES \('em_1', 'x@shellmail.ai', 'S', 'hello v1\s*'\);$/);
    expect(sql[1]).toContain("NULL);");
    expect(sql.slice(2)).toEqual(["DELETE FROM mail WHERE id = 'abc';", "DELETE FROM addrs WHERE addr = 'y@shellmail.ai';"]);
    expect(report).toEqual({ tokens_disabled: 0, mail: 2, mail_without_body: 1, sent: 0, deletions: 2, skipped_templates: ["sent_insert"] });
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
    expect(sql.at(-1)).toBe("DELETE FROM addrs WHERE addr = 'deleted@shellmail.ai';");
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
});
