// src/turnstile.ts — Cloudflare Turnstile on the /go pages and on owner signup and recovery (POST /v2/owners,
// /v2/owners/recover and their /signup and /recover pages).
// "on": both keys are set. "dev": neither is needed, because the mailer only writes to memory (tests, local
// dev). "unavailable": a real mailer without Turnstile; the pages that send mail fail closed (docs/deploy.md).
import type { Env } from "./env";

export type TurnstileMode = "on" | "dev" | "unavailable";

export function turnstileMode(env: Env): TurnstileMode {
  if (env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET) return "on";
  return env.MAILER_MODE === "memory" ? "dev" : "unavailable";
}

export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";
export const TURNSTILE_SCRIPT = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js`;
const SITEVERIFY = `${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`;
// Turnstile tokens are at most 2048 characters.
const MAX_TOKEN = 2048;

// What a token must have been issued for: the page's hostname and its widget's data-action. Without the
// check, a token solved on another site using our (public) site key, or on another of our pages, would pass.
export interface TurnstileExpect {
  hostname: string;
  action: "go-link" | "go-approve" | "go-notice" | "owner-signup" | "owner-recover";
}

// An object, so tests can replace verify(). Any failure (network, timeout, a bad answer) is a failed check.
export const turnstile = {
  async verify(env: Env, token: string, ip: string, expect: TurnstileExpect): Promise<boolean> {
    if (!env.TURNSTILE_SECRET || !token || token.length > MAX_TOKEN) return false;
    const form = new FormData();
    form.set("secret", env.TURNSTILE_SECRET);
    form.set("response", token);
    if (ip !== "unknown") form.set("remoteip", ip);
    try {
      const res = await fetch(SITEVERIFY, { method: "POST", body: form, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return false;
      const body = await res.json<{ success?: unknown; hostname?: unknown; action?: unknown }>();
      return body.success === true && body.hostname === expect.hostname && body.action === expect.action;
    } catch (error) {
      console.warn("turnstile_failed", JSON.stringify({ error: error instanceof Error ? error.name : typeof error }));
      return false;
    }
  },
};
