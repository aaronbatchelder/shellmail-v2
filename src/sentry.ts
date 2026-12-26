// src/sentry.ts
// Error reports to Sentry, off unless SENTRY_DSN is set. A report keeps only: error type, a scrubbed
// message (scrubText), stack frames (file, function, line, column), mechanism, request method and path with
// ids replaced, transaction name with ids replaced, SDK, release and environment. Headers (Authorization),
// cookies, bodies, query strings, user, IP, tags, extras, contexts, breadcrumbs and local variables are all
// dropped, whatever the SDK collected. captureMessage is called only with constant names.
import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions, Event, Exception, StackFrame } from "@sentry/cloudflare";
import type { Env } from "./env";
import { VERSION } from "./version";

const MAX_TEXT = 200;
const ID = /\b(?:ibx|em|tok|own|ex)_[a-z0-9]+\b/gi;

// Free text from an error: whatever it says, these never leave.
export function scrubText(s: string): string {
  return s
    .replace(/\bsm[aot]_[A-Za-z0-9_-]+/g, "<secret>")
    .replace(/\bhttps?:\/\/\S+/gi, "<url>")
    .replace(/[^\s@<>()"']+@[^\s@<>()"']+/g, "<email>")
    .replace(ID, ":id")
    .replace(/\d{4,}/g, "<n>")
    .slice(0, MAX_TEXT);
}

const template = (s: string) => s.replace(ID, ":id");

const frame = (f: StackFrame): StackFrame => ({ filename: f.filename, function: f.function, lineno: f.lineno, colno: f.colno, in_app: f.in_app });

const exception = (e: Exception): Exception => ({
  type: e.type,
  value: e.value === undefined ? undefined : scrubText(e.value),
  mechanism: e.mechanism && { type: e.mechanism.type, handled: e.mechanism.handled },
  stacktrace: e.stacktrace && { frames: e.stacktrace.frames?.map(frame) },
});

// Allowlist: builds a new event from the few fields that may leave the Worker.
export function scrubEvent<T extends Event>(event: T): T {
  const url = event.request?.url;
  const clean: Event = {
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    level: event.level,
    release: event.release,
    environment: event.environment,
    sdk: event.sdk,
    transaction: event.transaction === undefined ? undefined : template(event.transaction),
    message: event.message === undefined ? undefined : scrubText(event.message),
    exception: event.exception && { values: event.exception.values?.map(exception) },
    request: event.request && { method: event.request.method, url: url === undefined ? undefined : template(url.split(/[?#]/)[0]!) },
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
    integrations: (defaults) => defaults.filter((i) => i.name !== "Dedupe"),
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
  message(name: "mail_send_failed" | "mailer_misconfigured"): void {
    Sentry.captureMessage(name, "error");
  },
};
