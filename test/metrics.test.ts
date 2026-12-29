import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { EVENTS, LATENCY_BUCKETS, WAIT_BUCKETS, bucket, isSynthetic, metricsSink, track } from "../src/metrics";

afterEach(() => vi.restoreAllMocks());

const withBinding = () => {
  const writeDataPoint = vi.fn();
  return { env: { METRICS: { writeDataPoint } } as unknown as Env, writeDataPoint };
};

const RETENTION = { inboxes_purged: 2, inboxes_failed: 1, codes_deleted: 0, rate_events_deleted: 5, audit_deleted: 0, owner_links_cut: 3 };

describe("track", () => {
  it("writes the event and its dimensions in declared order", () => {
    const { env: e, writeDataPoint } = withBinding();
    track(e, "inbox_created", { anchored: true, keep: false, synthetic: false, client: "mcp" });
    expect(writeDataPoint).toHaveBeenCalledWith({ indexes: ["inbox_created"], blobs: ["inbox_created", "true", "false", "false", "mcp"], doubles: [1] });
  });

  it("writes an event's values after the count", () => {
    const { env: e, writeDataPoint } = withBinding();
    track(e, "retention_run", { had_failures: true }, RETENTION);
    expect(writeDataPoint).toHaveBeenCalledWith({ indexes: ["retention_run"], blobs: ["retention_run", "true"], doubles: [1, 2, 1, 0, 5, 0, 3] });
  });

  it("is a no-op without a METRICS binding", () => {
    expect(() => track({} as Env, "owner_signup", { intended_use: "codes", client: "none" })).not.toThrow();
  });

  it("never throws, even when the binding does", () => {
    const e = { METRICS: { writeDataPoint: () => { throw new Error("down"); } } } as unknown as Env;
    expect(() => track(e, "owner_signup", { intended_use: "codes", client: "none" })).not.toThrow();
  });

  it("drops a point with any dimension or value outside the allowed set, and logs nothing of it", () => {
    const write = vi.spyOn(metricsSink, "write");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    track(env, "inbox_created", { anchored: "acme.com" as unknown as boolean, keep: false, synthetic: false, client: "none" });
    track(env, "owner_signup", { intended_use: "owner@example.com" as "codes", client: "none" });
    track(env, "first_code", { client: "my-agent/1.0" as "mcp" });
    track(env, "owner_signup", { intended_use: "codes", client: "none", subject: "hello" } as unknown as { intended_use: "codes"; client: "none" });
    track(env, "email_subject" as "first_code", { client: "none" });
    // Values: only declared buckets for wait_for_code; only non-negative integers for counts.
    track(env, "wait_for_code", { outcome: "code", waited_s: 5, latency_s: "na", synthetic: false }, { waited_s: 7 as 5, latency_s: -1 });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: Number.NaN });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: -1 });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: 1.5 });
    track(env, "retention_run", { had_failures: false }, { ...RETENTION, inboxes_purged: 482913_000 });
    expect(write).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(10);
    const logged = JSON.stringify(warn.mock.calls);
    for (const s of ["acme.com", "owner@example.com", "my-agent", "hello", "email_subject", "482913"]) expect(logged).not.toContain(s);
  });

  it("rejects values outside the vocabulary at compile time", () => {
    // Never run: `npm run typecheck` fails if any of these compiles.
    const neverRun = () => {
      // @ts-expect-error a domain is not a dimension value
      track(env, "inbox_created", { anchored: "acme.com", keep: false, synthetic: false, client: "none" });
      // @ts-expect-error free text is not a client
      track(env, "first_inbox", { client: "my-agent" });
      // @ts-expect-error not an event
      track(env, "email_subject", {});
      // @ts-expect-error retention_run needs its counts
      track(env, "retention_run", { had_failures: false });
      // @ts-expect-error 7 is not a wait bucket
      track(env, "wait_for_code", { outcome: "code", waited_s: 5, latency_s: "na", synthetic: false }, { waited_s: 7, latency_s: -1 });
    };
    expect(neverRun).toBeTypeOf("function");
  });

  it("has only short tokens in its vocabulary: no address, domain or free text can be in it", () => {
    for (const dims of Object.values(EVENTS)) {
      for (const values of Object.values(dims)) {
        for (const v of values as readonly unknown[]) expect(String(v)).toMatch(/^(?:[a-z0-9_-]{1,24}|\d{1,3}\.\d{1,3}\.\d{1,3})$/);
      }
    }
  });
});

describe("bucket", () => {
  it("puts a value in the smallest bucket that holds it, else the last", () => {
    expect([0, 1, 3, 60, 61].map((s) => bucket(s, WAIT_BUCKETS))).toEqual([0, 1, 5, 60, 60]);
    expect([0, 7, 400, 999_999].map((s) => bucket(s, LATENCY_BUCKETS))).toEqual([1, 10, 600, 86400]);
  });
});

describe("isSynthetic", () => {
  it("is true only for the configured canary owner", () => {
    expect(isSynthetic({ CANARY_OWNER_ID: "own_canary" } as Env, "own_canary")).toBe(true);
    expect(isSynthetic({ CANARY_OWNER_ID: "own_canary" } as Env, "own_other")).toBe(false);
    expect(isSynthetic({} as Env, undefined)).toBe(false);
    expect(isSynthetic({ CANARY_OWNER_ID: "" } as Env, "")).toBe(false);
  });
});
