// test/metrics-helpers.ts
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { metricsSink } from "../src/metrics";

export interface Captured {
  event: string;
  dims: string[];
  doubles: number[];
}

// Records every data point instead of writing it. Undo with vi.restoreAllMocks() in afterEach.
export function captureMetrics() {
  const points: Captured[] = [];
  vi.spyOn(metricsSink, "write").mockImplementation((_env, p) => {
    const [event, ...dims] = (p.blobs ?? []).map(String);
    points.push({ event: event!, dims, doubles: p.doubles ?? [] });
  });
  return { points, of: (event: string) => points.filter((p) => p.event === event).map((p) => p.dims) };
}

// Like call() in helpers.ts, with extra request headers and an optional env override.
export async function callWith(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string>; env?: Env } = {},
) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://shellmail.test${path}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }),
    opts.env ?? env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}
