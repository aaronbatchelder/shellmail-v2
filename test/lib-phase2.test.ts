// test/lib-phase2.test.ts
import { describe, expect, it } from "vitest";
import { hmacSha256, newSecret, sha256B32, stableId, toHex } from "../src/lib/crypto";
import { ownerEmailProblem } from "../src/lib/owner-email";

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
