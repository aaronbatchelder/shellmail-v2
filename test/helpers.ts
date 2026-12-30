// test/helpers.ts
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { memoryOutbox } from "../src/mailer";
import { emailRateKey } from "../src/lib/ratekeys";

// The rate_events key a code request for `email` records under `name`, with the test RATE_KEY_SECRET.
export const emailKey = async (name: "code" | "code-day", email: string) => `${name}:${await emailRateKey(env.RATE_KEY_SECRET!, email)}`;

// `ip` sets CF-Connecting-IP; `env` overrides bindings for this one call.
export async function call(method: string, path: string, opts: { token?: string; body?: unknown; ip?: string; env?: Partial<Cloudflare.Env> } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.ip) headers["CF-Connecting-IP"] = opts.ip;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://shellmail.test${path}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }),
    opts.env ? { ...env, ...opts.env } : env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text, res };
}

export async function signup(email = "owner@example.com"): Promise<{ owner_key: string; agent_token: string }> {
  memoryOutbox.length = 0;
  await call("POST", "/v2/owners", { body: { email } });
  const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1];
  const r = await call("POST", "/v2/owners/verify", { body: { email, code } });
  return r.json;
}

export const pass = (domain: string) =>
  `mx.test; dkim=pass header.d=${domain} header.s=s1; spf=pass smtp.mailfrom=${domain}; dmarc=pass header.from=${domain}`;

export const dkimSignature = (domain: string) => `v=1; a=rsa-sha256; d=${domain}; s=s1; h=from:to:subject:date; b=x`;

export function rawEmail(o: { from: string; fromName?: string; to: string; subject: string; html?: string; text?: string; auth?: string; extraHeaders?: string[]; dkim?: string[] }): string {
  const lines: string[] = [];
  if (o.auth) lines.push(`Authentication-Results: ${o.auth}`);
  // A message the server passed for DKIM carries the matching signature. `dkim` overrides the signers.
  const signers = o.dkim ?? [...(o.auth ?? "").matchAll(/dkim=pass header\.d=([^\s;]+)/g)].map((m) => m[1]!);
  lines.push(...signers.map((d) => `DKIM-Signature: ${dkimSignature(d)}`));
  if (o.extraHeaders) lines.push(...o.extraHeaders);
  lines.push(
    `From: ${o.fromName ? `"${o.fromName}" ` : ""}<${o.from}>`,
    `To: <${o.to}>`,
    `Subject: ${o.subject}`,
    `Message-ID: <${crypto.randomUUID()}@test>`,
    "Date: Thu, 25 Dec 2026 10:00:00 +0000",
    "MIME-Version: 1.0",
  );
  if (o.html !== undefined) {
    lines.push("Content-Type: text/html; charset=utf-8", "", o.html);
  } else {
    lines.push("Content-Type: text/plain; charset=utf-8", "", o.text ?? "");
  }
  return lines.join("\r\n");
}

export async function deliver(o: Parameters<typeof rawEmail>[0], opts: { env?: Partial<Cloudflare.Env> } = {}): Promise<{ rejected: string | null }> {
  return deliverRaw(o.to, rawEmail(o), { from: o.from, env: opts.env });
}

// Delivers a hand-built message. `rawSize` can be overstated to exercise the size limit;
// `read` says whether the handler touched the body.
export async function deliverRaw(
  to: string,
  source: string,
  opts: { from?: string; rawSize?: number; env?: Partial<Cloudflare.Env> } = {},
): Promise<{ rejected: string | null; read: boolean }> {
  const bytes = new TextEncoder().encode(source);
  let rejected: string | null = null;
  let read = false;
  const message = {
    from: opts.from ?? "envelope@sender.test",
    to,
    headers: new Headers(),
    get raw() {
      read = true;
      return new Response(bytes).body!;
    },
    rawSize: opts.rawSize ?? bytes.byteLength,
    setReject(reason: string) { rejected = reason; },
    async forward() {},
    async reply() {},
  } as unknown as ForwardableEmailMessage;
  const ctx = createExecutionContext();
  await worker.email(message, opts.env ? { ...env, ...opts.env } : env, ctx);
  await waitOnExecutionContext(ctx);
  return { rejected, read };
}

// Nested too deeply for the parser; carries a sender name, subject and code that must go nowhere.
export function unparsable(to: string): string {
  const lines = [`From: "Secret Name" <a@acme.com>`, `To: <${to}>`, "Subject: secret subject 482913", "MIME-Version: 1.0"];
  for (let i = 0; i < 300; i++) lines.push(`Content-Type: multipart/mixed; boundary=b${i}`, "", `--b${i}`);
  lines.push("Content-Type: text/plain", "", "Your code is 482913");
  return lines.join("\r\n");
}

// A create_inbox body for tests that do not care about the site: inboxes need `for` unless any_sender is set.
export function inboxBody(body?: unknown): unknown {
  if (body === undefined) return { any_sender: true };
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const o = body as Record<string, unknown>;
  return "for" in o || "any_sender" in o ? o : { ...o, any_sender: true };
}
