// Which token to use, and the no-signup first run (spec section 4, device flow).
//
// Order: SHELLMAIL_TOKEN, then the stored token file, then a pending first-run session. With none of them, the
// first tool call starts a session (POST /v2/start) and the agent is asked to hand its human the approval link.
// The session secret and every token stay on disk and in this process: no tool result ever contains them.
import { Api, ApiFailure, type Json } from "./api.js";
import { CLIENT_ID } from "./config.js";
import type { DemoInbox, PendingSession, Store } from "./store.js";

// ShellMail v1 tokens (sm_ plus 64 hex characters). This package's name used to be v1's MCP server, so an old
// config may still pass one in SHELLMAIL_TOKEN: say so plainly instead of failing as an unknown token.
const V1_TOKEN = /^sm_[0-9a-f]{64}$/i;
const V1_TOKEN_ERROR: Json = {
  error: "shellmail_v1_token",
  message:
    "SHELLMAIL_TOKEN holds a ShellMail v1 token, but this is ShellMail 2, which works differently and does not accept v1 tokens.",
  next_step:
    "Tell your human. To keep using v1, they pin the old server (npx -y shellmail-mcp@1). To move to ShellMail 2, they remove SHELLMAIL_TOKEN from this server's settings and restart it; the next tool call gives them an approval link.",
};

export type Credential =
  | { kind: "ready"; token: string; source: "env" | "file"; notice?: string }
  | { kind: "pending"; session: PendingSession; justStarted: boolean };

export class Auth {
  private starting: Promise<PendingSession> | null = null;

  constructor(
    private readonly api: Api,
    private readonly store: Store,
    private readonly envToken: string | null,
  ) {}

  // The credential to use for the next request, starting a first run if there is none.
  async current(): Promise<Credential> {
    const ready = await this.readyToken();
    if (ready) return ready;
    const session = await this.liveSession();
    if (!session) return { kind: "pending", session: await this.start(), justStarted: true };
    try {
      const polled = await this.poll(session, 0);
      if (polled.status === "approved") return await this.approved(polled);
      return { kind: "pending", session, justStarted: false };
    } catch (e) {
      // A passing network problem: the demo token still works, so carry on with it.
      if (e instanceof ApiFailure && !isSessionGone(e) && session.demo) return { kind: "pending", session, justStarted: false };
      throw e;
    }
  }

  // wait_for_approval: long-polls the session for up to waitS seconds.
  async waitForApproval(waitS: number): Promise<Json> {
    const ready = await this.readyToken();
    // A token we already hold: the server says whether it is approved (GET /v2/me), no session secret needed.
    if (ready) {
      try {
        return await this.api.request("GET", "/v2/me", { token: ready.token });
      } catch (e) {
        if (e instanceof ApiFailure && e.status === 401 && ready.source === "file") await this.store.clearToken();
        throw e;
      }
    }
    const existing = await this.liveSession();
    if (!existing) return approvalNeeded(await this.start());
    const polled = await this.poll(existing, waitS);
    if (polled.status === "approved") {
      const cred = await this.approved(polled);
      return { status: "approved", approved_by: polled.approved_by ?? null, message: cred.notice, next_step: "Call create_inbox when a site asks for an email address." };
    }
    return {
      status: "pending",
      verify_url: typeof polled.verify_url === "string" ? polled.verify_url : existing.verify_url,
      user_code: existing.user_code,
      expires_at: existing.expires_at,
      message: "Your human has not approved yet.",
      next_step: `Make sure your own human has the link ${existing.verify_url} and the code ${existing.user_code} to type there, then call wait_for_approval again.`,
    };
  }

  private async readyToken(): Promise<Extract<Credential, { kind: "ready" }> | null> {
    if (this.envToken && V1_TOKEN.test(this.envToken)) throw new ApiFailure(400, V1_TOKEN_ERROR);
    if (this.envToken) return { kind: "ready", token: this.envToken, source: "env" };
    const token = await this.store.readToken();
    return token ? { kind: "ready", token, source: "file" } : null;
  }

  // A session started against another server is useless here: drop it.
  private async liveSession(): Promise<PendingSession | null> {
    const s = await this.store.readSession();
    if (s && s.api_url !== this.api.baseUrl) {
      await this.store.clearSession();
      return null;
    }
    return s;
  }

  private start(): Promise<PendingSession> {
    // Two tool calls at once must not start two sessions.
    this.starting ??= (async () => {
      try {
        const r = await this.api.request("POST", "/v2/start", { body: { client: CLIENT_ID } });
        const session: PendingSession = {
          api_url: this.api.baseUrl,
          session_secret: String(r.session_secret),
          user_code: String(r.user_code),
          verify_url: String(r.verify_url),
          expires_at: String(r.expires_at),
          demo: parseDemo(r.demo),
        };
        await this.store.writeSession(session);
        return session;
      } finally {
        this.starting = null;
      }
    })();
    return this.starting;
  }

  private async poll(session: PendingSession, waitS: number): Promise<Json> {
    try {
      return await this.api.request("POST", "/v2/start/poll", { body: { session_secret: session.session_secret, wait: waitS }, waitS });
    } catch (e) {
      if (!(e instanceof ApiFailure && isSessionGone(e))) throw e;
      // Denied is final: the server revoked the token. Forget the session; the next call can start over.
      if (e.body.error === "session_denied") {
        await this.store.clearSession();
        throw e;
      }
      // A session that has expired may still have been approved (approved sessions are polled for 7 days, and
      // the token is approved in place), so ask the server about the token before forgetting anything.
      const state = await this.tokenState(session);
      if (state.kind === "approved") return { status: "approved", agent_token: session.demo!.agent_token, approved_by: state.owner };
      if (state.kind === "unknown") throw e;
      // Expired and never approved: forget it, so the next call can start over. The API's error goes on as is.
      await this.store.clearSession();
      throw e;
    }
  }

  // What GET /v2/me says about the session's token, if it has one. "unknown": we could not find out.
  private async tokenState(session: PendingSession): Promise<{ kind: "approved"; owner: string | null } | { kind: "not_approved" } | { kind: "unknown" }> {
    if (!session.demo) return { kind: "not_approved" };
    try {
      const me = await this.api.request("GET", "/v2/me", { token: session.demo.agent_token });
      if (me.status === "approved") return { kind: "approved", owner: typeof me.owner === "string" ? me.owner : null };
      return { kind: "not_approved" };
    } catch (e) {
      return e instanceof ApiFailure && e.status === 401 ? { kind: "not_approved" } : { kind: "unknown" };
    }
  }

  private async approved(polled: Json): Promise<Extract<Credential, { kind: "ready" }>> {
    const token = String(polled.agent_token);
    await this.store.writeToken(token);
    await this.store.clearSession();
    const by = typeof polled.approved_by === "string" ? polled.approved_by : null;
    return {
      kind: "ready",
      token,
      source: "file",
      notice:
        `Your human approved ShellMail${by ? ` with the account ${by}` : ""}. Tell them which account this agent joined` +
        `${by ? ` (${by})` : ""}; if it is not theirs, stop using ShellMail and tell them.`,
    };
  }
}

const isSessionGone = (e: ApiFailure) => e.status === 410 && (e.body.error === "session_expired" || e.body.error === "session_denied");

function parseDemo(v: unknown): DemoInbox | null {
  if (!v || typeof v !== "object") return null;
  const d = v as Record<string, unknown>;
  if (typeof d.agent_token !== "string" || typeof d.inbox_id !== "string") return null;
  return { agent_token: d.agent_token, inbox_id: d.inbox_id, address: String(d.address), expires_at: String(d.expires_at) };
}

// What the agent is told when a first run has just started. No secret, no token.
export function approvalNeeded(s: PendingSession): Json {
  return {
    status: "approval_needed",
    verify_url: s.verify_url,
    user_code: s.user_code,
    expires_at: s.expires_at,
    message:
      "ShellMail needs your human's one-time approval before you can create inboxes for real sites. " +
      `Give this link and code only to your own human, word for word: "Open ${s.verify_url} and type the code ${s.user_code}." ` +
      "The page asks them to type the code; it never shows it. They type their own email there too; never suggest one.",
    next_step: "After giving your human the link, call wait_for_approval and keep calling it until it says approved.",
    demo_inbox: s.demo
      ? {
          inbox_id: s.demo.inbox_id,
          address: s.demo.address,
          expires_at: s.demo.expires_at,
          note: "Works now, before approval, but only receives ShellMail's own demo code: never use it to sign up for a site. To try it, call send_demo_code, then wait_for_code with this inbox_id.",
        }
      : null,
  };
}
