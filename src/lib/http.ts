// src/lib/http.ts
import type { Context } from "hono";
import { ApiError } from "./errors";

export async function readBody(c: Context, required = true): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) {
    if (!required) return {};
  } else {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // fall through
    }
  }
  throw new ApiError(400, "invalid_json", "The request body must be a JSON object.", "Send a JSON object body with Content-Type: application/json.");
}

// The longest any long poll holds a request. Many MCP clients cut a tool call at 60 s, so every wait answers
// well before that, even with a slow network either side.
export const MAX_WAIT_S = 50;

export function clampWait(raw: string | undefined, fallback = 30, max = MAX_WAIT_S): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// What long polls tell time with; tests replace it to skip the waiting.
export const clock = { now: () => Date.now(), sleep };
