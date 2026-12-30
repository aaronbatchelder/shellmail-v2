// test/start-helpers.ts — the no-signup first run: /v2/start, /v2/start/poll and the /go pages.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { memoryOutbox } from "../src/mailer";
import { call } from "./helpers";

type Opts = { ip?: string; env?: Partial<Cloudflare.Env>; headers?: Record<string, string>; cf?: Record<string, unknown> };

export const start = (body: Record<string, unknown> = {}, opts: Parameters<typeof call>[2] = {}) => call("POST", "/v2/start", { ...opts, body });
export const poll = (session_secret: string, opts: Parameters<typeof call>[2] = {}) =>
  call("POST", "/v2/start/poll", { ...opts, body: { session_secret, wait: 0 } });

// A browser request to a /go page: GET, or POST of an HTML form.
export async function page(method: "GET" | "POST", path: string, fields: Record<string, string> = {}, opts: Opts = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.ip) headers["CF-Connecting-IP"] = opts.ip;
  let body: string | undefined;
  if (method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(fields).toString();
  }
  const ctx = createExecutionContext();
  const init: RequestInit & { cf?: unknown } = { method, headers, body };
  if (opts.cf) init.cf = opts.cf;
  const res = await worker.fetch(new Request(`https://shellmail.test${path}`, init as RequestInit), opts.env ? { ...env, ...opts.env } : env, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, text: await res.text(), headers: res.headers };
}

// The /go path of a session's verify_url.
export const goPath = (verifyUrl: string) => new URL(verifyUrl).pathname;

// The magic link in the newest mail to `email`, as a path.
export function linkPath(email: string): string {
  const mail = [...memoryOutbox].reverse().find((m) => m.to === email);
  if (!mail) throw new Error(`no mail to ${email}`);
  const m = /https:\/\/[^\s/]+(\/go\/link\/[a-z2-7]+)/.exec(mail.text);
  if (!m) throw new Error("no link in the mail");
  return m[1]!;
}

// Start a session, ask for a link to `email` and return everything a test needs to approve it.
export async function startAndLink(email: string, body: Record<string, unknown> = {}) {
  const s = await start(body);
  const go = goPath(s.json.verify_url);
  // The page asks the human to type the code their agent shows.
  const sent = await page("POST", go, { email, confirm_code: s.json.user_code });
  if (sent.status !== 200) throw new Error(`link not sent: ${sent.status} ${sent.text}`);
  return { session: s.json, go, link: linkPath(email), code: s.json.user_code as string };
}

// `fields`: confirm_code, the code the agent shows, which every approval needs.
export const approve = (link: string, opts: Opts = {}, fields: Record<string, string> = {}) => page("POST", link, { action: "approve", ...fields }, opts);
export const deny = (link: string, opts: Opts = {}) => page("POST", link, { action: "deny" }, opts);
