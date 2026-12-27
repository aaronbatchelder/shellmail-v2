// test/lib-phase2.test.ts
import { describe, expect, it } from "vitest";
import { hmacSha256, newSecret, sha256B32, stableId, toHex } from "../src/lib/crypto";
import { ownerEmailProblem } from "../src/lib/owner-email";
import { replyHeaders, threadIdOf } from "../src/lib/threads";

describe("crypto additions", () => {
  it("makes sm_ secrets, and stable ids that depend on prefix and input only", async () => {
    expect(newSecret("sm")).toMatch(/^sm_[a-z2-7]{32}$/);
    expect(await sha256B32("x")).toMatch(/^[a-z2-7]{16}$/);
    expect(await stableId("tok", "a@b")).toBe(await stableId("tok", "a@b"));
    expect(await stableId("tok", "a@b")).not.toBe(await stableId("ibx", "a@b"));
    expect(await stableId("ibx", "a@b")).toMatch(/^ibx_[a-z2-7]{16}$/);
  });

  it("computes HMAC-SHA256 (RFC 4231 test case 2)", async () => {
    const mac = await hmacSha256(new TextEncoder().encode("Jefe"), "what do ya want for nothing?");
    expect(toHex(mac)).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });
});

describe("ownerEmailProblem", () => {
  it("is the owner email rule, shared by signup, v1 recovery and the migration", () => {
    const env = { DOMAIN: "shellmail.test", RESERVED_EMAIL_DOMAINS: "shellmail.ai" };
    expect(ownerEmailProblem("o'brien@example.com", env)).toBeNull();
    expect(ownerEmailProblem("a@b", env)).toBe("invalid");
    expect(ownerEmailProblem("agent@shellmail.test", env)).toBe("reserved");
    expect(ownerEmailProblem("agent@x.shellmail.ai", env)).toBe("reserved");
    expect(ownerEmailProblem("someone@host.invalid", env)).toBe("reserved");
  });

  it("keeps Stage A's demo domain reserved", () => {
    const env = { DOMAIN: "shellmail.test", TRY_DOMAIN: "TryMail.dev" };
    expect(ownerEmailProblem("agent@trymail.dev", env)).toBe("reserved");
  });
});

describe("threadIdOf", () => {
  it("uses the root of References, then In-Reply-To, then the Message-ID", async () => {
    const root = await threadIdOf({ messageId: "<A@x>" }, "em_1");
    expect(root).toMatch(/^th_[a-z2-7]{16}$/);
    expect(await threadIdOf({ messageId: "<b@x>", inReplyTo: "<a@x>" }, "em_2")).toBe(root);
    expect(await threadIdOf({ messageId: "<c@x>", inReplyTo: "<b@x>", references: "<a@x> <b@x>" }, "em_3")).toBe(root);
    expect(await threadIdOf({}, "em_4")).not.toBe(await threadIdOf({}, "em_5"));
  });
});

describe("replyHeaders", () => {
  it("replies to a valid Message-ID and extends its References chain", () => {
    expect(replyHeaders({ messageId: "<p3@x>", inReplyTo: "<p2@x>", references: "<p1@x> <p2@x>" })).toEqual({ inReplyTo: "<p3@x>", references: "<p1@x> <p2@x> <p3@x>" });
    // No References: the parent's In-Reply-To stands in for it.
    expect(replyHeaders({ messageId: "<p2@x>", inReplyTo: "<p1@x>", references: null })).toEqual({ inReplyTo: "<p2@x>", references: "<p1@x> <p2@x>" });
    expect(replyHeaders({ messageId: "<p1@x>", inReplyTo: null, references: null })).toEqual({ inReplyTo: "<p1@x>", references: "<p1@x>" });
  });

  it("never copies a malformed id into a header, and keeps References short", () => {
    // No valid parent id: nothing to thread on, so neither header is set.
    expect(replyHeaders({ messageId: "<bad id>\r\nBcc: x@y.z", inReplyTo: null, references: "junk <ok@x>" })).toEqual({ inReplyTo: null, references: null });
    expect(replyHeaders({ messageId: "<p2@x>", inReplyTo: null, references: "junk <a b> <ok@x>" })).toEqual({ inReplyTo: "<p2@x>", references: "<ok@x> <p2@x>" });
    expect(replyHeaders({ messageId: null, inReplyTo: null, references: null })).toEqual({ inReplyTo: null, references: null });
    // Only printable US-ASCII: no controls (NEL ends a line for some mail software), DEL or non-ASCII.
    for (const bad of ["<id\u0085Bcc:x@y.z>", "<id\u0001@x>", "<id\u007f@x>", "<idé@x>", "<id\u2028@x>"]) {
      expect(replyHeaders({ messageId: bad, inReplyTo: null, references: null }), JSON.stringify(bad)).toEqual({ inReplyTo: null, references: null });
      expect(replyHeaders({ messageId: "<p2@x>", inReplyTo: null, references: `${bad} <ok@x>` }).references).toBe("<ok@x> <p2@x>");
    }
    const long = Array.from({ length: 40 }, (_, i) => `<id-${i}-${"x".repeat(30)}@example.com>`).join(" ");
    const r = replyHeaders({ messageId: "<last@x>", inReplyTo: null, references: long })!;
    expect(r.references!.length).toBeLessThanOrEqual(900);
    expect(r.references!.startsWith("<id-0-")).toBe(true); // the root stays
    expect(r.references!.endsWith("<last@x>")).toBe(true);
  });
});
