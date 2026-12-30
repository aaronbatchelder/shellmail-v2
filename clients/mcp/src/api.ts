// A thin REST client. No logic of its own (spec section 6, Clients): the server decides what a token may see.
import { CLIENT_HEADER, CLIENT_ID } from "./config.js";

export type Fetch = typeof fetch;
export type Json = Record<string, unknown>;

// The API's error shape, passed to the agent unchanged ({error, message, next_step} plus any extra fields).
export class ApiFailure extends Error {
  constructor(
    public readonly status: number,
    public readonly body: Json,
  ) {
    super(typeof body.message === "string" ? body.message : String(body.error));
  }
}

export interface RequestOptions {
  token?: string | null;
  body?: Json;
  query?: Record<string, string | number | boolean | undefined>;
  // How long the server may hold the request (a long poll), in seconds. The client waits that plus a margin.
  waitS?: number;
}

const MARGIN_MS = 15_000;

export class Api {
  constructor(
    public readonly baseUrl: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  async request(method: string, path: string, opts: RequestOptions = {}): Promise<Json> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { [CLIENT_HEADER]: CLIENT_ID, Accept: "application/json" };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    if (opts.body) headers["Content-Type"] = "application/json";

    let res: Response;
    let text: string;
    // The body is read inside the try too: a connection that drops after the headers is a network error as well.
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout((opts.waitS ?? 0) * 1000 + MARGIN_MS),
      });
      text = await res.text();
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new ApiFailure(0, {
        error: timedOut ? "client_timeout" : "network_error",
        message: timedOut ? "ShellMail did not answer in time." : `Could not reach ShellMail at ${this.baseUrl}.`,
        next_step: "Try again in a moment. If it keeps failing, tell your human ShellMail is unreachable.",
      });
    }

    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = null;
    }
    const body = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Json) : null;
    if (!res.ok) {
      if (body && typeof body.error === "string") throw new ApiFailure(res.status, body);
      throw new ApiFailure(res.status, {
        error: "bad_response",
        message: `ShellMail answered HTTP ${res.status} without an error body.`,
        next_step: "Try again in a moment. If it keeps failing, check SHELLMAIL_API_URL points at a ShellMail server.",
      });
    }
    if (!body) {
      throw new ApiFailure(res.status, {
        error: "bad_response",
        message: "ShellMail answered with something that is not JSON.",
        next_step: "Check SHELLMAIL_API_URL points at a ShellMail server.",
      });
    }
    return body;
  }
}
