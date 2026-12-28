// test/lib.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { newId, newSecret, randomCode6, safeEqual, sha256Hex } from "../src/lib/crypto";
import { parseTtl } from "../src/lib/time";
import { baseDomain, domainOf, hostMatches, normalizeDomain, registrableHost } from "../src/lib/domains";
import { clampWait } from "../src/lib/http";
import { HOUR, checkRate } from "../src/lib/ratelimit";

describe("crypto", () => {
  it("makes prefixed ids and secrets", () => {
    expect(newId("ibx")).toMatch(/^ibx_[a-z2-7]{16}$/);
    expect(newSecret("sma")).toMatch(/^sma_[a-z2-7]{32}$/);
    expect(newSecret("sma")).not.toBe(newSecret("sma"));
  });
  it("makes 6-digit codes", () => {
    for (let i = 0; i < 50; i++) expect(randomCode6()).toMatch(/^\d{6}$/);
  });
  it("hashes and compares", async () => {
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});

describe("time", () => {
  it("parses ttl strings", () => {
    expect(parseTtl("30m")).toBe(30 * 60_000);
    expect(parseTtl("2h")).toBe(2 * 3_600_000);
    expect(parseTtl("7d")).toBe(7 * 86_400_000);
    expect(parseTtl("0h")).toBeNull();
    expect(parseTtl("5y")).toBeNull();
    expect(parseTtl("abc")).toBeNull();
  });
});

describe("domains", () => {
  it("normalizes urls and hosts", () => {
    expect(normalizeDomain("https://www.Acme-Cloud.io/signup?x=1")).toBe("acme-cloud.io");
    expect(normalizeDomain("app.acme.com")).toBe("app.acme.com");
    expect(normalizeDomain("not a domain")).toBeNull();
    expect(normalizeDomain("localhost")).toBeNull();
  });
  it.each([
    ["www.com", "www.com"],
    ["https://www.co.uk/signup", "www.co.uk"],
    ["www.www.com", "www.com"],
    ["www.acme.co.uk", "acme.co.uk"],
  ])("strips www only when a site is left: %s is %s", (input, domain) => {
    expect(normalizeDomain(input)).toBe(domain);
  });
  it("matches hosts to domains", () => {
    expect(hostMatches("mail.acme.com", "acme.com")).toBe(true);
    expect(hostMatches("acme.com", "acme.com")).toBe(true);
    expect(hostMatches("acme.com.evil.io", "acme.com")).toBe(false);
    expect(hostMatches("notacme.com", "acme.com")).toBe(false);
  });
  it("finds sender and base domains", () => {
    expect(domainOf("No-Reply@Mail.Acme.com")).toBe("mail.acme.com");
    expect(domainOf("bad")).toBeNull();
    expect(baseDomain("a.b.acme.com")).toBe("acme.com");
    expect(baseDomain("shop.acme.co.uk")).toBe("acme.co.uk");
    expect(baseDomain("myapp.vercel.app")).toBe("myapp.vercel.app");
    expect(baseDomain("evil.vercel.app")).not.toBe(baseDomain("myapp.vercel.app"));
  });
  it("resists url and address tricks", () => {
    expect(normalizeDomain("https://acme.com:x@evil.io/p")).toBeNull();
    expect(normalizeDomain("https://acme.com.evil.io")).toBe("acme.com.evil.io");
    expect(normalizeDomain("acme.com.")).toBe("acme.com");
    expect(domainOf("a@acme.com/evil.io")).toBeNull();
    expect(domainOf("a@acme.com:evil.io")).toBeNull();
    expect(domainOf("a@www.x.com")).toBe("www.x.com");
  });
});

describe("http", () => {
  it("clamps wait seconds", () => {
    expect(clampWait(undefined)).toBe(30);
    expect(clampWait("5")).toBe(5);
    expect(clampWait("999")).toBe(50);
    expect(clampWait("60")).toBe(50);
    expect(clampWait("-3")).toBe(0);
    expect(clampWait("x")).toBe(30);
    expect(clampWait("")).toBe(30);
  });
});

describe("public suffix list", () => {
  it.each([
    ["mail.bank.co.il", "bank.co.il"],
    ["evil.co.il", "evil.co.il"],
    ["mail.bank.com.ua", "bank.com.ua"],
    ["mail.bank.co.id", "bank.co.id"],
    ["mail.bank.com.my", "bank.com.my"],
    ["mail.bank.co.th", "bank.co.th"],
    ["a.shop.myshopify.com", "shop.myshopify.com"],
    ["a.bucket.s3.amazonaws.com", "bucket.s3.amazonaws.com"],
    ["a.user.github.io", "user.github.io"],
    ["MAIL.ACME.COM", "acme.com"],
    ["mx.shellmail.test", "shellmail.test"],
    ["co.il", "co.il"],
  ])("baseDomain(%s) is %s", (host, site) => {
    expect(baseDomain(host)).toBe(site);
  });

  it.each(["co.il", "com.ua", "co.id", "com.my", "co.th", "myshopify.com", "s3.amazonaws.com", "github.io", "com", "localhost"])("registrableHost(%s) is null", (suffix) => {
    expect(registrableHost(suffix)).toBeNull();
  });

  it("keeps a host that one party can register, as written", () => {
    expect(registrableHost("Mail.Bank.co.il.")).toBe("mail.bank.co.il");
    expect(registrableHost("user.github.io")).toBe("user.github.io");
  });
});

describe("rate limit message", () => {
  const refusal = async (key: string, windowMs: number) => {
    await checkRate(env.DB, key, 1, windowMs);
    return checkRate(env.DB, key, 1, windowMs).catch((e) => e.nextStep);
  };
  it("says when to come back", async () => {
    expect(await refusal("hourly", HOUR)).toBe("Wait up to 60 minutes and try again.");
    expect(await refusal("daily", 24 * HOUR)).toBe("Try again tomorrow.");
  });
});

it("indexes tokens by owner", async () => {
  const { results } = await env.DB.prepare("EXPLAIN QUERY PLAN SELECT id FROM tokens WHERE owner_id = ?").bind("o").all<{ detail: string }>();
  expect(results.map((r) => r.detail).join()).toContain("idx_tokens_owner");
});
