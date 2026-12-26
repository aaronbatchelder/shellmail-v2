// src/lib/http.ts
import type { Context } from "hono";
import { ApiError } from "./errors";

// The largest JSON body any route takes: room for a v1 send at MAX_SEND_BYTES (256 KB) with JSON escaping.
export const MAX_BODY_BYTES = 1024 * 1024;

const tooLarge = () => new ApiError(413, "too_large", `The request body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB.`, "Send a smaller request.");

// The body as text, refused once it passes `max` bytes: a declared Content-Length is checked first, and the
// stream is cut off as soon as it runs over, so an oversized body is never held whole or parsed.
export async function readCapped(req: Request, max: number): Promise<string> {
  const declared = Number(req.headers.get("Content-Length"));
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const ch of chunks) {
    all.set(ch, at);
    at += ch.byteLength;
  }
  return new TextDecoder().decode(all);
}

export async function readBody(c: Context, required = true): Promise<Record<string, unknown>> {
  const text = await readCapped(c.req.raw, MAX_BODY_BYTES);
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

export function clampWait(raw: string | undefined, fallback = 30, max = 60): number {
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
