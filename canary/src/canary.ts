// canary/src/canary.ts
// End-to-end check of ShellMail through its public API: a real email with a fresh code reaches an inbox,
// and the API returns that code. A failed check is retried once; then the heartbeat is pinged (or its /fail
// URL). Logs only pass/fail, the failing step, the latency and the attempts: never a token, key, address or code.

export interface CanaryEnv {
  CANARY_MODE: string; // "fresh", "fixed" or "v1"
  API_BASE: string;
  FROM_ADDRESS: string;
  FROM_DOMAIN: string;
  FIXED_INBOX_ID?: string;
  CANARY_AGENT_TOKEN?: string;
  RESEND_API_KEY?: string;
  HEARTBEAT_URL?: string;
  // v1 mode (after cutover): a migrated-style Full sm_ token and its address. The check goes through the v1
  // path old clients use, GET /api/mail/otp.
  CANARY_V1_TOKEN?: string;
  V1_ADDRESS?: string;
}

export type Stage = "config" | "create" | "cursor" | "send" | "wait" | "untrusted" | "match" | "delete" | "heartbeat" | "internal";

export interface CanaryResult {
  ok: boolean;
  mode: Mode;
  stage: Stage | null;
  latency_ms: number | null;
  attempts: number;
  // The check passed but its fresh inbox could not be deleted (it expires in 30 minutes anyway).
  delete_failed: boolean;
}

export interface Deps {
  fetch: typeof fetch;
  now: () => number;
  code: () => string;
  sleep: (ms: number) => Promise<void>;
  timeout: (ms: number) => AbortSignal;
}

type Mode = "fresh" | "fixed" | "v1";

const RESEND_URL = "https://api.resend.com/emails";
const WAIT_S = 60;
const FIXED_WAITS = 2; // list_emails waits per attempt in fixed mode
const ATTEMPTS = 2; // a failure is reported only after two failed checks in a row
const RETRY_DELAY_MS = 60_000;
// Every request is bounded: a wait by its own length plus this margin, anything else by this alone.
const REQUEST_TIMEOUT_MS = 15_000;
const WAIT_TIMEOUT_MS = WAIT_S * 1000 + REQUEST_TIMEOUT_MS;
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
  timeout: (ms) => AbortSignal.timeout(ms),
};

async function request(
  deps: Deps,
  stage: Stage,
  url: string,
  init: RequestInit,
  ok: number[] = [200],
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; json: any }> {
  let res: Response;
  let json: any;
  try {
    // The signal also bounds reading the body.
    res = await deps.fetch(url, { ...init, signal: deps.timeout(timeoutMs) });
    json = await res.json().catch(() => null);
  } catch {
    throw new Failed(stage);
  }
  if (!ok.includes(res.status)) throw new Failed(stage);
  return { status: res.status, json };
}

const configured = (env: CanaryEnv, mode: Mode) =>
  Boolean(env.RESEND_API_KEY && env.HEARTBEAT_URL && env.API_BASE && env.FROM_DOMAIN && env.FROM_ADDRESS) &&
  (mode === "v1" ? Boolean(env.CANARY_V1_TOKEN && env.V1_ADDRESS) : Boolean(env.CANARY_AGENT_TOKEN) && (mode === "fresh" || Boolean(env.FIXED_INBOX_ID)));

// One check. Returns the failing stage (null on success) and the send-to-fetch latency.
type Outcome = { stage: Stage | null; latency: number | null; deleteFailed: boolean };

const V1_WAIT_MS = 30_000;

// v1 mode: mail the Full token's own address and fetch the code with GET /api/mail/otp, as v1 clients do, then
// delete that email so the address stays small. Passes only for this run's code from a verified sender.
async function checkV1(env: CanaryEnv, deps: Deps): Promise<Outcome> {
  const headers = { Authorization: `Bearer ${env.CANARY_V1_TOKEN}`, "Content-Type": "application/json" };
  let latency: number | null = null;
  try {
    const code = deps.code();
    const since = new Date(deps.now() - 1000).toISOString();
    await request(deps, "send", RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.FROM_ADDRESS, to: [env.V1_ADDRESS], subject: "ShellMail canary", text: `Your ShellMail verification code is ${code}.` }),
    });
    const sentAt = deps.now();
    const query = `since=${encodeURIComponent(since)}&from=${encodeURIComponent(env.FROM_DOMAIN)}&timeout=${V1_WAIT_MS}`;
    let r: { json: any } = { json: null };
    for (let i = 0; i < 2 && !r.json?.found; i++) {
      r = await request(deps, "wait", `${env.API_BASE}/api/mail/otp?${query}`, { method: "GET", headers }, [200], V1_WAIT_MS + REQUEST_TIMEOUT_MS);
    }
    if (!r.json?.found) throw new Failed("wait");
    if (r.json.sender_verified !== true) throw new Failed("untrusted");
    latency = deps.now() - sentAt;
    if (r.json.code !== code) throw new Failed("match");
    const id = String(r.json.email_id ?? "");
    const deleteFailed = !/^em_[a-z2-7]{16}$/.test(id) ||
      (await request(deps, "delete", `${env.API_BASE}/api/mail/${id}`, { method: "DELETE", headers }).then(() => false, () => true));
    return { stage: null, latency, deleteFailed };
  } catch (error) {
    return { stage: error instanceof Failed ? error.stage : "internal", latency, deleteFailed: false };
  }
}

async function check(env: CanaryEnv, mode: Mode, deps: Deps): Promise<Outcome> {
  if (mode === "v1") return checkV1(env, deps);
  const headers = { Authorization: `Bearer ${env.CANARY_AGENT_TOKEN}`, "Content-Type": "application/json" };
  const api = (stage: Stage, method: string, path: string, opts: { body?: unknown; ok?: number[]; wait?: number } = {}) =>
    request(
      deps,
      stage,
      `${env.API_BASE}${path}`,
      { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) },
      opts.ok,
      opts.wait ? opts.wait * 1000 + REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
    );
  const fromDomain = encodeURIComponent(env.FROM_DOMAIN);
  // The canary's own mail must be trusted: an ignored or withheld report means verification is broken.
  const codeOf = async (id: string, wait: number): Promise<string | null> => {
    const r = await api("wait", "GET", `/v2/inboxes/${id}/code?wait=${wait}&from_domain=${fromDomain}`, { ok: [200, 409, 422, 504], wait });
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
      // Worded like a real verification email: the extractor ignores "<word> code" phrases it does not know
      // (promo code, zip code), and "canary code" was one of them. test/canary-e2e.test.ts guards this.
      body: JSON.stringify({ from: env.FROM_ADDRESS, to: [address], subject: "ShellMail canary", text: `Your ShellMail verification code is ${code}.` }),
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
        const r = await api("wait", "GET", `/v2/inboxes/${id}/emails?after=${encodeURIComponent(cursor)}&wait=${WAIT_S}&from_domain=${fromDomain}`, { wait: WAIT_S });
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

    // A failed delete is reported in the log line but does not fail the check: the path under test worked,
    // and the inbox expires in 30 minutes anyway.
    let deleteFailed = false;
    if (created) {
      const inbox = created;
      created = null;
      deleteFailed = await api("delete", "DELETE", `/v2/inboxes/${inbox}`).then(() => false, () => true);
    }
    return { stage: null, latency, deleteFailed };
  } catch (error) {
    return { stage: error instanceof Failed ? error.stage : "internal", latency, deleteFailed: false };
  } finally {
    // A fresh inbox is deleted even when the check failed. Best effort: it expires in 30 minutes anyway.
    if (created) await deps.fetch(`${env.API_BASE}/v2/inboxes/${created}`, { method: "DELETE", headers, signal: deps.timeout(REQUEST_TIMEOUT_MS) }).catch(() => undefined);
  }
}

export async function runCanary(env: CanaryEnv, deps: Deps = defaultDeps): Promise<CanaryResult> {
  const mode: Mode = env.CANARY_MODE === "fixed" ? "fixed" : env.CANARY_MODE === "v1" ? "v1" : "fresh";
  let outcome: Outcome = { stage: "config", latency: null, deleteFailed: false };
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
    const pinged = await deps.fetch(url, { method: "GET", signal: deps.timeout(REQUEST_TIMEOUT_MS) }).then((r) => r.ok, () => false);
    if (!pinged && outcome.stage === null) outcome = { ...outcome, stage: "heartbeat" };
  }
  const result: CanaryResult = { ok: outcome.stage === null, mode, stage: outcome.stage, latency_ms: outcome.latency, attempts, delete_failed: outcome.deleteFailed };
  console.log("canary", JSON.stringify(result));
  return result;
}
