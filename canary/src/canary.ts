// canary/src/canary.ts
// End-to-end check of ShellMail through its public API: a real email with a fresh code reaches an inbox,
// and the API returns that code. A failed check is retried once; then the heartbeat is pinged (or its /fail
// URL). Logs only pass/fail, the failing step, the latency and the attempts: never a token, key, address or code.

export interface CanaryEnv {
  CANARY_MODE: string; // "fresh" or "fixed"
  API_BASE: string;
  FROM_ADDRESS: string;
  FROM_DOMAIN: string;
  FIXED_INBOX_ID?: string;
  CANARY_AGENT_TOKEN?: string;
  RESEND_API_KEY?: string;
  HEARTBEAT_URL?: string;
}

export type Stage = "config" | "create" | "cursor" | "send" | "wait" | "untrusted" | "match" | "delete" | "heartbeat" | "internal";

export interface CanaryResult {
  ok: boolean;
  mode: "fresh" | "fixed";
  stage: Stage | null;
  latency_ms: number | null;
  attempts: number;
}

export interface Deps {
  fetch: typeof fetch;
  now: () => number;
  code: () => string;
  sleep: (ms: number) => Promise<void>;
}

const RESEND_URL = "https://api.resend.com/emails";
const WAIT_S = 60;
const FIXED_WAITS = 2; // list_emails waits per attempt in fixed mode
const ATTEMPTS = 2; // a failure is reported only after two failed checks in a row
const RETRY_DELAY_MS = 60_000;
const TTL = "30m";

class Failed extends Error {
  constructor(readonly stage: Stage) {
    super(stage);
  }
}

// 100000-999999, so the code never starts with 0.
export function randomCode(): string {
  return String(100_000 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 900_000));
}

const defaultDeps: Deps = {
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  code: randomCode,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

async function request(deps: Deps, stage: Stage, url: string, init: RequestInit, ok: number[] = [200]): Promise<{ status: number; json: any }> {
  let res: Response;
  try {
    res = await deps.fetch(url, init);
  } catch {
    throw new Failed(stage);
  }
  const json = await res.json().catch(() => null);
  if (!ok.includes(res.status)) throw new Failed(stage);
  return { status: res.status, json };
}

const configured = (env: CanaryEnv, mode: "fresh" | "fixed") =>
  Boolean(env.CANARY_AGENT_TOKEN && env.RESEND_API_KEY && env.HEARTBEAT_URL && env.API_BASE && env.FROM_DOMAIN && env.FROM_ADDRESS) &&
  (mode === "fresh" || Boolean(env.FIXED_INBOX_ID));

// One check. Returns the failing stage (null on success) and the send-to-fetch latency.
async function check(env: CanaryEnv, mode: "fresh" | "fixed", deps: Deps): Promise<{ stage: Stage | null; latency: number | null }> {
  const headers = { Authorization: `Bearer ${env.CANARY_AGENT_TOKEN}`, "Content-Type": "application/json" };
  const api = (stage: Stage, method: string, path: string, opts: { body?: unknown; ok?: number[] } = {}) =>
    request(deps, stage, `${env.API_BASE}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, opts.ok);
  const fromDomain = encodeURIComponent(env.FROM_DOMAIN);
  // The canary's own mail must be trusted: an ignored or withheld report means verification is broken.
  const codeOf = async (id: string, wait: number): Promise<string | null> => {
    const r = await api("wait", "GET", `/v2/inboxes/${id}/code?wait=${wait}&from_domain=${fromDomain}`, { ok: [200, 409, 422, 504] });
    if (r.status === 409 || r.status === 422) throw new Failed("untrusted");
    if (r.status === 504) throw new Failed("wait");
    return r.json?.code ?? null;
  };

  let created: string | null = null;
  let latency: number | null = null;
  try {
    let id: string;
    let address: string;
    let cursor = "start";
    if (mode === "fresh") {
      const { json } = await api("create", "POST", "/v2/inboxes", { body: { ttl: TTL }, ok: [201] });
      if (!json?.inbox_id || !json?.address) throw new Failed("create");
      id = created = json.inbox_id;
      address = json.address;
    } else {
      id = env.FIXED_INBOX_ID!;
      const { json } = await api("cursor", "GET", "/v2/inboxes");
      const found = (json?.inboxes ?? []).find((i: { inbox_id: string }) => i.inbox_id === id);
      if (!found) throw new Failed("cursor");
      address = found.address;
      const page = await api("cursor", "GET", `/v2/inboxes/${id}/emails?wait=0`);
      cursor = page.json?.latest_email_id ?? "start";
    }

    const code = deps.code();
    await request(deps, "send", RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.FROM_ADDRESS, to: [address], subject: "ShellMail canary", text: `Your ShellMail canary code is ${code}.` }),
    });
    const sentAt = deps.now();

    let got: string | null;
    if (mode === "fresh") {
      got = await codeOf(id, WAIT_S);
    } else {
      // Earlier runs' codes are still in the inbox: wait past the cursor for this run's email,
      // then check wait_for_code returns it as the newest trusted code.
      let arrived = false;
      let withheld = false;
      for (let i = 0; i < FIXED_WAITS && !arrived; i++) {
        const r = await api("wait", "GET", `/v2/inboxes/${id}/emails?after=${encodeURIComponent(cursor)}&wait=${WAIT_S}&from_domain=${fromDomain}`);
        const emails = (r.json?.emails ?? []) as { codes?: string[]; withheld?: string }[];
        withheld ||= emails.some((e) => e.withheld);
        arrived = emails.some((e) => !e.withheld && e.codes?.includes(code));
        cursor = r.json?.latest_email_id ?? cursor;
      }
      if (!arrived) throw new Failed(withheld ? "untrusted" : "wait");
      got = await codeOf(id, 0);
    }
    latency = deps.now() - sentAt;
    if (got !== code) throw new Failed("match");

    if (created) {
      await api("delete", "DELETE", `/v2/inboxes/${created}`);
      created = null;
    }
    return { stage: null, latency };
  } catch (error) {
    return { stage: error instanceof Failed ? error.stage : "internal", latency };
  } finally {
    // A fresh inbox is deleted even when the check failed. Best effort: it expires in 30 minutes anyway.
    if (created) await deps.fetch(`${env.API_BASE}/v2/inboxes/${created}`, { method: "DELETE", headers }).catch(() => undefined);
  }
}

export async function runCanary(env: CanaryEnv, deps: Deps = defaultDeps): Promise<CanaryResult> {
  const mode = env.CANARY_MODE === "fixed" ? "fixed" : "fresh";
  let outcome: { stage: Stage | null; latency: number | null } = { stage: "config", latency: null };
  let attempts = 0;
  if (configured(env, mode)) {
    for (;;) {
      attempts++;
      outcome = await check(env, mode, deps);
      if (outcome.stage === null || attempts >= ATTEMPTS) break;
      await deps.sleep(RETRY_DELAY_MS);
    }
  }
  // Success pings the heartbeat; failure pings /fail, which opens an incident at once.
  if (env.HEARTBEAT_URL) {
    const url = outcome.stage === null ? env.HEARTBEAT_URL : `${env.HEARTBEAT_URL}/fail`;
    const pinged = await deps.fetch(url, { method: "GET" }).then((r) => r.ok, () => false);
    if (!pinged && outcome.stage === null) outcome = { ...outcome, stage: "heartbeat" };
  }
  const result: CanaryResult = { ok: outcome.stage === null, mode, stage: outcome.stage, latency_ms: outcome.latency, attempts };
  console.log("canary", JSON.stringify(result));
  return result;
}
