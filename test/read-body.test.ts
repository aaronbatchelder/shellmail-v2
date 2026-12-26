// test/read-body.test.ts
import type { Context } from "hono";
import { describe, expect, it } from "vitest";
import { MAX_BODY_BYTES, readBody } from "../src/lib/http";
import { ApiError } from "../src/lib/errors";
import { call, signup } from "./helpers";

const ctx = (req: Request) => ({ req: { raw: req, header: (k: string) => req.headers.get(k) ?? undefined } }) as unknown as Context;
const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof ApiError ? [e.status, e.code] : String(e);
  }
  return "accepted";
};

describe("readBody", () => {
  it("reads a JSON object within the cap", async () => {
    expect(await readBody(ctx(new Request("https://x/", { method: "POST", body: JSON.stringify({ a: 1 }) })))).toEqual({ a: 1 });
  });

  it("refuses a body over the cap before parsing it, whether or not it declares a length", async () => {
    const big = JSON.stringify({ a: "x".repeat(MAX_BODY_BYTES) });
    expect(await refusal(readBody(ctx(new Request("https://x/", { method: "POST", body: big }))))).toEqual([413, "too_large"]);
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode("x".repeat(64 * 1024)));
        c.close();
      },
    });
    expect(await refusal(readBody(ctx(new Request("https://x/", { method: "POST", body: stream, duplex: "half" } as RequestInit))))).toEqual([413, "too_large"]);
    const lying = new Request("https://x/", { method: "POST", headers: { "Content-Length": String(MAX_BODY_BYTES + 1) }, body: "{}" });
    expect(await refusal(readBody(ctx(lying)))).toEqual([413, "too_large"]);
  });

  it("applies to API routes", async () => {
    const { owner_key } = await signup();
    const r = await call("PUT", "/v2/settings", { token: owner_key, body: { pad: "x".repeat(MAX_BODY_BYTES) } });
    expect([r.status, r.json.error]).toEqual([413, "too_large"]);
  });
});
