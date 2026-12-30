// src/sentry.ts
// Error reports to Sentry, off unless SENTRY_DSN is set. A report keeps only: error type, the message
// (scrubbed by scrubText, and only for the few types in MESSAGE_TYPES; otherwise a constant), stack frames (file, function, line, column), mechanism, request method and origin and
// path, and the transaction name, with every non-route path segment replaced by :param, SDK, release and
// environment, and for a failed retention step its step tag and a fingerprint rebuilt from it. Headers (Authorization),
// cookies, bodies, query strings, user, IP, tags, extras, contexts, breadcrumbs and local variables are all
// dropped, whatever the SDK collected. captureMessage is called only with constant names.
import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions, Event, Exception, StackFrame } from "@sentry/cloudflare";
import type { Env } from "./env";
import { ROUTES } from "./policy";
import { VERSION } from "./version";

const MAX_TEXT = 200;
const ID = /\b(?:ibx|em|tok|own|ex|ses)_[a-z0-9]+\b/gi;

// Free text from an error: whatever it says, these never leave.
export function scrubText(s: string): string {
  return s
    .replace(/\bsm[aost]_[A-Za-z0-9_-]+/g, "<secret>")
    .replace(/\bhttps?:\/\/\S+/gi, "<url>")
    .replace(/[^\s@<>()"']+@[^\s@<>()"']+/g, "<email>")
    .replace(ID, ":id")
    .replace(/\d{4,}/g, "<n>")
    .slice(0, MAX_TEXT);
}

// The fixed words of our routes ("v2", "inboxes", "code", ...). Any other path segment (an id, an address,
// a code someone pasted) becomes :param, so a path can only ever read as a route pattern.
const ROUTE_WORDS = new Set(Object.keys(ROUTES).flatMap((k) => k.split(" ")[1]!.split("/").filter((w) => w && !w.startsWith(":"))));

const templatePath = (path: string) =>
  path
    .split("/")
    .map((seg) => (seg === "" || ROUTE_WORDS.has(seg) ? seg : ":param"))
    .join("/");

// "GET /v2/inboxes/x/code" -> "GET /v2/inboxes/:param/code". Anything not shaped like that is dropped.
function templateTransaction(t: string): string | undefined {
  const m = /^([A-Z]{1,10}) (\/\S*)$/.exec(t);
  return m ? scrubText(`${m[1]} ${templatePath(m[2]!.split(/[?#]/)[0]!)}`) : undefined;
}

// Origin and templated path; never the query string or fragment. An unparseable URL is dropped.
function templateUrl(u: string): string | undefined {
  try {
    const url = new URL(u);
    return `${url.origin}${templatePath(url.pathname)}`;
  } catch {
    return undefined;
  }
}

const frame = (f: StackFrame): StackFrame => ({ filename: f.filename, function: f.function, lineno: f.lineno, colno: f.colno, in_app: f.in_app });

// Error types whose messages the runtime writes about code (a property name, a bad date), not about data.
// Every other type (Error, SyntaxError from JSON.parse, library errors) can quote input, so only its type
// and a constant leave; the stack still shows where it happened. Our own constant messages are kept too.
const MESSAGE_TYPES = new Set(["TypeError", "RangeError", "ReferenceError"]);
const OWN_MESSAGE = /^inbound_transient_failure: [A-Za-z]{1,40}$/;
const WITHHELD = "message withheld";
const TYPE_NAME = /^[A-Za-z_$][\w$]{0,63}$/;

const messageOf = (type: string | undefined, value: string): string =>
  (type !== undefined && MESSAGE_TYPES.has(type)) || OWN_MESSAGE.test(value) ? scrubText(value) : WITHHELD;

const exception = (e: Exception): Exception => ({
  type: e.type === undefined ? undefined : TYPE_NAME.test(e.type) ? e.type : "Error",
  value: e.value === undefined ? undefined : messageOf(e.type, e.value),
  mechanism: e.mechanism && { type: e.mechanism.type, handled: e.mechanism.handled },
  stacktrace: e.stacktrace && { frames: e.stacktrace.frames?.map(frame) },
});

// The retention steps (src/retention.ts), the only tag value an event may carry.
export const RETENTION_STEPS = ["owner_codes", "rate_events", "code_retries", "audit", "unclaimed", "start_sessions", "owner_links", "inboxes", "held_digest", "site_outcomes"] as const;
export type RetentionStep = (typeof RETENTION_STEPS)[number];
const stepTag = (tags: Event["tags"]) => {
  const step = tags?.step;
  return typeof step === "string" && (RETENTION_STEPS as readonly string[]).includes(step) ? { step } : undefined;
};

// Allowlist: builds a new event from the few fields that may leave the Worker.
export function scrubEvent<T extends Event>(event: T): T {
  const url = event.request?.url;
  const tags = stepTag(event.tags);
  const message = event.message === undefined ? undefined : scrubText(event.message);
  const clean: Event = {
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    level: event.level,
    release: event.release,
    environment: event.environment,
    sdk: event.sdk,
    transaction: event.transaction === undefined ? undefined : templateTransaction(event.transaction),
    message,
    tags,
    // Sentry groups by message, not tags: one issue per retention step needs this. Rebuilt, never passed on.
    fingerprint: tags && message ? [message, tags.step] : undefined,
    exception: event.exception && { values: event.exception.values?.map(exception) },
    request: event.request && { method: event.request.method, url: url === undefined ? undefined : templateUrl(url) },
  };
  return clean as T;
}

// Tests set a transport here to see what would be sent through the real Worker.
export const sentryTest: { transport?: CloudflareOptions["transport"] } = {};

export function sentryOptions(env: Env): CloudflareOptions {
  return {
    dsn: env.SENTRY_DSN,
    enabled: Boolean(env.SENTRY_DSN),
    environment: env.SENTRY_ENVIRONMENT,
    release: VERSION,
    // SDK 11: dataCollection replaces sendDefaultPii. Collect nothing; scrubEvent is the guarantee.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    // The client is shared by every invocation in an isolate (SDK 11), so Dedupe would drop a repeat of the
    // same error from the next request, such as a second mail_send_failed: alerts count those.
    // Fetch would add sentry-trace and baggage (the DSN's public key, org id) to every outgoing request,
    // telemetry and the mail provider included; no trace headers go out at all.
    integrations: (defaults) => defaults.filter((i) => i.name !== "Dedupe" && i.name !== "Fetch"),
    tracePropagationTargets: [],
    beforeBreadcrumb: () => null,
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: () => null,
    // A busy inbox defers mail on purpose (the sender retries): not a fault.
    ignoreErrors: [/inbound_transient_failure: InboxBusy/],
    ...(sentryTest.transport ? { transport: sentryTest.transport } : {}),
  };
}

// The calls the rest of the code makes. An object, so tests can spy on it.
export const report = {
  error(error: unknown): void {
    Sentry.captureException(error);
  },
  message(name: "mail_send_failed" | "mailer_misconfigured" | "retention_step_failed" | "go_miss_flood", tags?: { step: RetentionStep }): void {
    Sentry.captureMessage(name, tags ? { level: "error", tags, fingerprint: [name, tags.step] } : "error");
  },
};
