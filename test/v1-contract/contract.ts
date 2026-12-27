// test/v1-contract/contract.ts
// The v1 API contract, written only from v1's public documents (docs/v1-contract.md lists them; shapes follow
// https://shellmail.ai/openapi.json, the most precise of them), as checks
// any client of v1 relies on. Runs in Vitest against a local Worker (test/v1-contract.test.ts) and over HTTP
// against a deployed server (scripts/v1-contract.mjs). No Vitest or Worker imports here.
export interface Res {
  status: number;
  json: any;
  text: string;
}

export interface Api {
  // token: undefined uses the Full token under test; null sends no Authorization header.
  call(method: string, path: string, body?: unknown, token?: string | null): Promise<Res>;
  // Gets one email into the mailbox. Locally a simulated delivery; over HTTP someone mails it in
  // (scripts/v1-contract.mjs --receive-manual), since v2 refuses mail to its own domains.
  receive(o: { subject: string; text: string }): Promise<void>;
  address: string;
  // An address outside the server under test that the send case mails (v2 refuses its own domains: loops).
  sendTo: string;
  token: string;
  sandboxToken?: string; // for the v2 profile check
}

export interface Case {
  id: string;
  source: string; // where in v1's public documents the behavior is stated
  needs?: "receive" | "send" | "destroy"; // over HTTP these run only when allowed
  run(api: Api): Promise<void>;
}

export class ContractError extends Error {}
export function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new ContractError(msg);
}

type Kind = "string" | "number" | "boolean" | "array" | "object" | "string|null" | "number|null" | "object|null";
export function shape(value: any, spec: Record<string, Kind>, where: string): void {
  check(value && typeof value === "object", `${where}: expected an object`);
  for (const [key, kind] of Object.entries(spec)) {
    const v = value[key];
    const actual = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
    check(kind.split("|").includes(actual), `${where}.${key}: expected ${kind}, got ${actual}`);
  }
}

const ok = (r: Res, where: string) => check(r.status >= 200 && r.status < 300, `${where}: HTTP ${r.status} ${r.text.slice(0, 200)}`);
// openapi.json EmailSummary and Email.
const EMAIL = {
  id: "string", from_addr: "string|null", from_name: "string|null", subject: "string|null", received_at: "string",
  is_read: "boolean", otp_code: "string|null", otp_link: "string|null", expires_at: "string|null",
} as const;
const FULL_EMAIL = { ...EMAIL, body_text: "string|null", body_html: "string|null", is_archived: "boolean" } as const;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// openapi.json Error: {"error": "<message>"}. v2 adds code and next_step beside it.
const isError = (r: Res) => typeof r.json?.error === "string" && r.json.error.length > 0;
const unique = () => `contract-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

async function received(api: Api, subject: string) {
  const list = await api.call("GET", "/api/mail?limit=100");
  const e = list.json.emails.find((m: any) => m.subject === subject);
  check(e, `the email "${subject}" is listed`);
  return e;
}

export const CASES: Case[] = [
  {
    id: "health",
    source: "llms.txt, Links: Health Check https://shellmail.ai/health; ClawHub SKILL.md: GET /health (unauthenticated)",
    async run(api) {
      const r = await api.call("GET", "/health", undefined, null);
      ok(r, "GET /health");
      // openapi.json /health: {service, status, domain}.
      shape(r.json, { service: "string", status: "string", domain: "string" }, "health");
    },
  },
  {
    id: "auth-required",
    source: "llms.txt, Authentication: all endpoints except POST /api/addresses require Bearer token auth",
    async run(api) {
      const r = await api.call("GET", "/api/mail", undefined, null);
      check(r.status === 401, `GET /api/mail without a token: expected 401, got ${r.status}`);
      check(isError(r), "error responses carry an `error` message string");
    },
  },
  {
    id: "list",
    source: 'llms.txt, List Emails: GET /api/mail, unread/limit/offset; Returns {"address", "unread_count", "emails": [...]}',
    async run(api) {
      const r = await api.call("GET", "/api/mail?limit=5&offset=0");
      ok(r, "GET /api/mail");
      shape(r.json, { address: "string", unread_count: "number", emails: "array" }, "list");
      check(r.json.address === api.address, "list.address is the token's address");
      check(r.json.emails.length <= 5, "limit is honored");
      for (const e of r.json.emails) shape(e, EMAIL, "list.emails[]");
    },
  },
  {
    id: "receive-read-flags-delete",
    source: "llms.txt: Read Email (GET /api/mail/:id), Mark Read/Archive (PATCH), Delete Email (DELETE); SKILL.md API table",
    needs: "receive",
    async run(api) {
      const subject = unique();
      await api.receive({ subject, text: "Contract body. Your verification code is 482913." });
      const e = await received(api, subject);
      const read = await api.call("GET", `/api/mail/${e.id}`);
      ok(read, "GET /api/mail/:id");
      shape(read.json, FULL_EMAIL, "read");
      check(ISO.test(read.json.received_at), "received_at is an ISO 8601 time");
      check(read.json.expires_at === null || Date.parse(read.json.expires_at) > Date.parse(read.json.received_at), "expires_at is after received_at");
      check(read.json.id === e.id && read.json.subject === subject, "read returns the same email");
      check(String(read.json.body_text ?? read.json.body_html).includes("Contract body"), "read returns the body");

      ok(await api.call("PATCH", `/api/mail/${e.id}`, { is_read: true }), "PATCH is_read");
      const unread = await api.call("GET", "/api/mail?unread=true&limit=100");
      check(!unread.json.emails.some((m: any) => m.id === e.id), "unread=true leaves out a read email");
      ok(await api.call("PATCH", `/api/mail/${e.id}`, { is_archived: true }), "PATCH is_archived");

      ok(await api.call("DELETE", `/api/mail/${e.id}`), "DELETE /api/mail/:id");
      check((await api.call("GET", `/api/mail/${e.id}`)).status === 404, "a deleted email is gone");
    },
  },
  {
    id: "read-unknown",
    source: "llms.txt, Read Email (an id that is not in the mailbox cannot be read)",
    async run(api) {
      const r = await api.call("GET", "/api/mail/em_aaaaaaaaaaaaaaaa");
      check(r.status === 404, `unknown id: expected 404, got ${r.status}`);
      check(isError(r), "a 404 carries an `error` message");
    },
  },
  {
    id: "otp",
    source: 'llms.txt, Get Latest OTP: GET /api/mail/otp?timeout=&from=; Returns {"found": true, "code", "from", "subject"}',
    needs: "receive",
    async run(api) {
      const subject = unique();
      await api.receive({ subject, text: "Your verification code is 739104" });
      const r = await api.call("GET", "/api/mail/otp?timeout=30000");
      ok(r, "GET /api/mail/otp");
      shape(r.json, { found: "boolean" }, "otp");
      check(r.json.found === true && r.json.code === "739104", `otp finds the newest code (got ${JSON.stringify(r.json.code)})`);
      shape(r.json, { code: "string", link: "string|null", from: "string|null", subject: "string|null", email_id: "string", received_at: "string" }, "otp");
      const none = await api.call("GET", "/api/mail/otp?from=no-such-sender.invalid");
      ok(none, "GET /api/mail/otp with from");
      check(none.json.found === false, "from filters by sender");
      // openapi.json: code and link are nullable and present.
      check(none.json.code === null && none.json.link === null, "a miss returns code: null and link: null");
    },
  },
  {
    id: "search",
    source: 'llms.txt, Search Emails: GET /api/mail/search?q=&from=&has_otp=&limit=; Returns {"count", "emails": [...]}',
    async run(api) {
      const r = await api.call("GET", "/api/mail/search?q=contract&has_otp=true&limit=100");
      ok(r, "GET /api/mail/search (limit 100, openapi.json's maximum)");
      shape(r.json, { count: "number", emails: "array" }, "search");
      check(r.json.count === r.json.emails.length, "search.count is the number of emails returned");
      for (const e of r.json.emails) shape(e, EMAIL, "search.emails[]");
    },
  },
  {
    id: "send-sent",
    source: 'llms.txt, Send Email: POST /api/mail/send {to, subject, body_text, body_html?, reply_to_id?}; Returns {"ok": true, "id", "message_id": "<...@shellmail.ai>"}; List Sent Emails',
    needs: "send",
    async run(api) {
      const subject = unique();
      const r = await api.call("POST", "/api/mail/send", { to: api.sendTo, subject, body_text: "Contract send." });
      check(r.status === 201, `POST /api/mail/send: expected 201 (openapi.json), got ${r.status} ${r.text.slice(0, 200)}`);
      shape(r.json, { ok: "boolean", id: "string", message_id: "string" }, "send");
      check(r.json.ok === true && /^<[^<>@\s]+@[^<>\s]+>$/.test(r.json.message_id), "send returns ok and a Message-ID");
      const sent = await api.call("GET", "/api/mail/sent?limit=50&offset=0");
      ok(sent, "GET /api/mail/sent");
      shape(sent.json, { address: "string", sent_count: "number", emails: "array" }, "sent");
      const item = sent.json.emails.find((e: any) => e.subject === subject);
      check(item, "the sent email is listed");
      shape(item, { id: "string", to_addr: "string", subject: "string|null", received_at: "string", message_id: "string" }, "sent.emails[]");
      const missing = await api.call("POST", "/api/mail/send", { to: api.sendTo, subject });
      check(missing.status === 400 && isError(missing), "body_text is required (openapi.json)");
    },
  },
  {
    id: "threads",
    source: 'llms.txt, List Threads: GET /api/mail/threads {"threads", "count"}; Get Thread: GET /api/mail/threads/:id {"thread_id", "subject", "messages", "message_count"}',
    async run(api) {
      const r = await api.call("GET", "/api/mail/threads?limit=20&offset=0");
      ok(r, "GET /api/mail/threads");
      shape(r.json, { threads: "array", count: "number" }, "threads");
      for (const t of r.json.threads) {
        shape(t, { thread_id: "string", message_count: "number", unread_count: "number", last_message_at: "string", subject: "string|null", last_message: "object|null" }, "threads[]");
        if (t.last_message) check(["inbound", "outbound"].includes(t.last_message.direction), "last_message.direction is inbound or outbound");
      }
      const first = r.json.threads[0];
      if (!first) return;
      const t = await api.call("GET", `/api/mail/threads/${first.thread_id}`);
      ok(t, "GET /api/mail/threads/:id");
      shape(t.json, { thread_id: "string", subject: "string|null", messages: "array", message_count: "number" }, "thread");
      check(t.json.message_count === t.json.messages.length, "message_count counts the messages");
      for (const m of t.json.messages) {
        shape(m, { id: "string", from_addr: "string|null", to_addr: "string|null", subject: "string|null", body_text: "string|null", received_at: "string", is_read: "boolean" }, "thread.messages[]");
        check(["inbound", "outbound"].includes(m.direction), "a message's direction is inbound or outbound");
      }
    },
  },
  {
    id: "webhook",
    source: "openapi.json: GET /api/webhook {configured, url, has_secret}; PUT {url, secret?} -> {ok, url, secret}; DELETE",
    async run(api) {
      const before = await api.call("GET", "/api/webhook");
      ok(before, "GET /api/webhook");
      shape(before.json, { configured: "boolean", url: "string|null", has_secret: "boolean" }, "webhook status");
      const r = await api.call("PUT", "/api/webhook", { url: "https://contract-test.example.com/hook" });
      ok(r, "PUT /api/webhook");
      shape(r.json, { ok: "boolean", url: "string", secret: "string" }, "webhook");
      check(r.json.secret.startsWith("whsec_"), "a generated secret starts with whsec_");
      const own = await api.call("PUT", "/api/webhook", { url: "https://contract-test.example.com/hook", secret: "contract-secret-0123456789" });
      check(own.json?.secret === "contract-secret-0123456789", "PUT keeps a secret the caller chose");
      const after = await api.call("GET", "/api/webhook");
      check(after.json.configured === true && after.json.has_secret === true && !after.text.includes("contract-secret"), "GET shows a secret exists, never the secret");
      ok(await api.call("DELETE", "/api/webhook"), "DELETE /api/webhook");
    },
  },
  {
    id: "auth-status",
    source: 'llms.txt, Authentication Tiers: GET /api/auth/status -> {"address", "plan", "daily_limit", "authentication": {...}}',
    async run(api) {
      const r = await api.call("GET", "/api/auth/status");
      ok(r, "GET /api/auth/status");
      shape(r.json, { address: "string", plan: "string", daily_limit: "number", authentication: "object" }, "status");
      check(r.json.daily_limit === ({ free: 10, shell: 50, reef: 100 } as Record<string, number>)[r.json.plan], "daily_limit matches the plan (Free 10, Shell 50, Reef 100)");
    },
  },
  {
    id: "recover",
    source: "llms.txt, Recover Token: POST /api/recover {address, recovery_email} sends a new token to the recovery email",
    async run(api) {
      // A recovery email that does not match: nothing is sent and nothing is revealed.
      const r = await api.call("POST", "/api/recover", { address: api.address, recovery_email: "not-the-owner@contract-test.invalid" }, null);
      check(r.status === 200, `POST /api/recover: expected 200 (openapi.json), got ${r.status}`);
      check(!/sm_[a-z0-9]/i.test(r.text), "the response never contains a token");
    },
  },
  {
    id: "signup-gone",
    source: "v2 change (spec section 9): POST /api/addresses returns 410 with the upgrade command",
    async run(api) {
      const r = await api.call("POST", "/api/addresses", { local: "contract-new", recovery_email: "x@contract-test.invalid" }, null);
      check(r.status === 410 && r.json.code === "gone", `POST /api/addresses: expected 410 gone, got ${r.status}`);
    },
  },
  {
    id: "sandbox-refused",
    source: "v2 property (spec section 4): v1 paths serve Full tokens only",
    async run(api) {
      if (!api.sandboxToken) return;
      const r = await api.call("GET", "/api/mail", undefined, api.sandboxToken);
      check(r.status === 403 && r.json.code === "not_in_profile", `Sandbox token on /api/mail: expected 403 not_in_profile, got ${r.status}`);
    },
  },
  {
    id: "delete-address",
    source: "llms.txt, Delete Address: DELETE /api/addresses/me deletes the address and all its mail",
    needs: "destroy",
    async run(api) {
      ok(await api.call("DELETE", "/api/addresses/me"), "DELETE /api/addresses/me");
      check((await api.call("GET", "/api/mail")).status === 401, "the token stops working");
    },
  },
];
