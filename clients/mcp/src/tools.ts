// The MCP tools. They mirror the Sandbox agent endpoints (spec sections 4 and 9) plus two first-run helpers.
// Descriptions are part of the product: short, plain, saying when to use each tool and what it shows.
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ApiFailure, type Api, type Json } from "./api.js";
import { approvalNeeded, type Auth } from "./auth.js";
import type { Store } from "./store.js";

// The server caps waits at 50 s too: the MCP SDK's own clients give up on a request after 60 s by default.
export const MAX_WAIT_S = 50;
const DEFAULT_WAIT_S = 30;

const id = (what: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, `${what} is the id ShellMail returned, like ibx_...`)
    .describe(`The ${what} ShellMail returned.`);
const inboxId = id("inbox_id");
const waitSeconds = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_S)
  .optional()
  .describe(`How long to wait, in seconds (0 to ${MAX_WAIT_S}, default ${DEFAULT_WAIT_S}).`);
const after = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .optional()
  .describe('Only emails that arrived after this email_id (the latest_email_id of an earlier call), or "start" for all.');
const trustedOnly = z
  .boolean()
  .optional()
  .describe("Leave out mail from unverified or other-domain senders entirely (default true). Set false to also see them listed, withheld, with the reason.");

const SAFETY =
  "You only ever see codes, links, sender and subject from verified senders, never an email body, and ShellMail cannot send email.";

export function registerTools(server: McpServer, deps: { api: Api; auth: Auth; store: Store }): void {
  const { api, auth } = deps;
  const run = runner(deps);

  server.registerTool(
    "create_inbox",
    {
      title: "Create a disposable inbox",
      description:
        "Create a fresh email address for one signup or verification. Use this when a website or app asks for an email " +
        "address and will send a code or link. `for` is required: the domain of the site you are signing up for (like " +
        "github.com). Only verified mail from that site counts, which blocks lookalike phishing. Give the site the returned " +
        "address, then call wait_for_code. Reuse an inbox you already have for the same site (list_inboxes) rather than " +
        "creating another: each owner may create only a few per site a month, and hold only a few at once. If this " +
        "refuses with site_cap_reached or inbox_cap_reached, follow its next_step. If it refuses with site_opted_out, the " +
        "site asked not to get ShellMail addresses: do not try to get around it; ask your human to sign up with their own " +
        "email. If the result has a `warning`, the site may be refusing ShellMail addresses: tell your human, and if no code " +
        "arrives, ask them to use their own email. " +
        `${SAFETY} On a new install the first call instead returns an approval link for your human: follow its next_step.`,
      inputSchema: {
        for: z
          .string()
          .max(253)
          .nullable()
          .describe("Required. The site you are signing up for, as a domain or URL (like github.com). Pass null only together with any_sender: true."),
        any_sender: z
          .boolean()
          .optional()
          .describe("Discouraged. true creates an inbox not bound to a site: a code from any verified sender then counts. Use only when you cannot know the site, with for: null."),
        ttl: z.string().regex(/^\d{1,4}[mhd]$/).optional().describe("How long the inbox lives, like 30m, 2h or 7d. Default: your owner's setting."),
        keep: z
          .boolean()
          .optional()
          .describe("true for an inbox that does not expire, for a site you will come back to. Only if your owner allows it (otherwise keep_not_allowed)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(
        (token) => api.request("POST", "/v2/inboxes", { token, body: compact({ for: args.for ?? undefined, any_sender: args.any_sender, ttl: args.ttl, keep: args.keep }) }),
        // A brand-new install: the inbox needs approval first, so say that rather than fail.
        { onStart: true },
      ),
  );

  server.registerTool(
    "wait_for_code",
    {
      title: "Wait for a verification code or link",
      description:
        "Wait for the verification code or sign-in link to arrive in an inbox, and return it. Use this right after giving a " +
        "site the inbox's address. It returns a code or link only from a verified sender on the inbox's `for` site. " +
        "Each code or link is returned once: call it again only to wait for a new one (for example after asking the site " +
        "to resend). Mail counts only if it arrives while you wait or within minutes of creating the inbox or your last " +
        "wait; otherwise it answers arrived_unrequested: ask the site to resend, then call it again. If it answers status " +
        "\"waiting\", nothing has come yet: call it again. If it reports ignored emails, do not use them; call it again " +
        "to keep waiting. If it answers held_for_owner, the email asks to approve a new device or sign-in, an app's access " +
        "or an account change: tell your human the email_id, because only your human may act on it; never try to get " +
        `that code or link another way. ${SAFETY}`,
      inputSchema: {
        inbox_id: inboxId,
        wait_seconds: waitSeconds,
        from_domain: z.string().max(253).optional().describe("Only accept mail from this site, for an inbox created without `for`."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => {
      const wait = args.wait_seconds ?? DEFAULT_WAIT_S;
      // A code is handed over once. If the answer is lost on the way (the connection failed), one retry with the
      // same retry_key gets the same answer back from the server, within its 10-second window. The retry waits only
      // for what is left of the wait, so both together stay within the MCP client's 60 seconds; the server replays a
      // stored answer before it reads the wait.
      const retryKey = randomUUID();
      return run(async (token) => {
        const deadline = Date.now() + wait * 1000;
        const ask = (waitS: number) =>
          api.request("GET", `/v2/inboxes/${args.inbox_id}/code`, { token, query: { wait: waitS, from_domain: args.from_domain, retry_key: retryKey }, waitS });
        try {
          return await ask(wait);
        } catch (e) {
          if (e instanceof ApiFailure && e.body.error === "network_error") return ask(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
          throw e;
        }
      });
    },
  );

  server.registerTool(
    "wait_for_email",
    {
      title: "Wait for the next email",
      description:
        "Wait until a new email arrives in an inbox, then list it. Use this when you expect mail that may not hold a code " +
        "(like a welcome or confirmation email), or to watch for more mail: pass the latest_email_id of your last call as " +
        `\`after\`. For codes and links, prefer wait_for_code. A code or link shown once (here or by wait_for_code) is not ` +
        `shown again: the email then carries code_withheld with the reason. ${SAFETY}`,
      inputSchema: { inbox_id: inboxId, after, wait_seconds: waitSeconds, trusted_only: trustedOnly },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => {
      const wait = args.wait_seconds ?? DEFAULT_WAIT_S;
      return run((token) =>
        api.request("GET", `/v2/inboxes/${args.inbox_id}/emails`, {
          token,
          query: { wait, after: args.after, trusted_only: args.trusted_only ?? true },
          waitS: wait,
        }),
      );
    },
  );

  server.registerTool(
    "list_emails",
    {
      title: "List emails in an inbox",
      description:
        "List the emails already in an inbox, newest first, without waiting. Use this to see what arrived, for example after " +
        "wait_for_code keeps waiting. Mail from an unverified or other-domain sender is left out, or with trusted_only false, " +
        "listed with only the reason it was withheld. Each code or link is shown once, by whichever call shows it first; " +
        "after that, for mail that arrived when you were not waiting, and for mail held for your human (held_for_owner), " +
        "the email carries code_withheld instead. " +
        `${SAFETY}`,
      inputSchema: { inbox_id: inboxId, after, trusted_only: trustedOnly },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      run((token) =>
        api.request("GET", `/v2/inboxes/${args.inbox_id}/emails`, { token, query: { after: args.after, trusted_only: args.trusted_only ?? true } }),
      ),
  );

  server.registerTool(
    "list_inboxes",
    {
      title: "List your inboxes",
      description: "List your live inboxes with their inbox_id, address, `for` site and expiry. Use this to find an inbox you created earlier.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => run((token) => api.request("GET", "/v2/inboxes", { token })),
  );

  server.registerTool(
    "delete_inbox",
    {
      title: "Delete an inbox",
      description:
        "Delete an inbox and its mail now, instead of waiting for it to expire. Use this when the signup is done and you no " +
        "longer need the address. It cannot be undone, and the address stops receiving mail.",
      inputSchema: { inbox_id: inboxId },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (args) => run((token) => api.request("DELETE", `/v2/inboxes/${args.inbox_id}`, { token })),
  );

  server.registerTool(
    "wait_for_approval",
    {
      title: "Wait for your human to approve ShellMail",
      description:
        "Check whether your human has approved ShellMail, waiting up to wait_seconds. Use this after giving your human the " +
        "approval link from a first-run result, and call it again while it says pending. Once approved, tell your human " +
        "which account you joined. If ShellMail is not set up yet, or ShellMail says to start a new session, this starts " +
        "one and returns a new approval link.",
      inputSchema: { wait_seconds: waitSeconds },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return ok(await auth.waitForApproval(args.wait_seconds ?? DEFAULT_WAIT_S));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    "send_demo_code",
    {
      title: "Send a demo code to the demo inbox",
      description:
        "Use this only if your first-run result included a demo_inbox: puts a test code from ShellMail into it, once per setup, so " +
        "you can try wait_for_code before your human approves. Many servers offer no demo inbox; then this says so and " +
        "you simply wait for approval. Never use a demo inbox to sign up for a site.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    () =>
      run(
        async (token) => {
          try {
            return await api.request("POST", "/v2/demo/send", { token });
          } catch (e) {
            // No demo here (none issued, expired, or the server has none): not a failure of the agent's.
            if (e instanceof ApiFailure && (e.body.error === "demo_unavailable" || e.body.error === "not_found")) return noDemo(String(e.body.error));
            throw e;
          }
        },
        { withoutDemo: () => noDemo("no_demo_inbox") },
      ),
  );
}

// Runs one API call with the right token, and turns the outcome into a tool result.
function runner({ auth, store }: { auth: Auth; store: Store }) {
  return async (call: (token: string) => Promise<Json>, opts: { onStart?: boolean; withoutDemo?: () => Json } = {}): Promise<CallToolResult> => {
    try {
      const cred = await auth.current();
      if (cred.kind === "ready") {
        try {
          const result = await call(cred.token);
          return ok(cred.notice ? { ...result, notice: cred.notice } : result);
        } catch (e) {
          // A stored token that the server refuses is dead (revoked, or an unapproved session that expired).
          if (e instanceof ApiFailure && e.status === 401 && cred.source === "file") {
            await store.clearToken();
          }
          throw e;
        }
      }
      const { session, justStarted } = cred;
      if (justStarted && opts.onStart) return ok(approvalNeeded(session));
      if (!session.demo) {
        if (opts.withoutDemo) return ok(opts.withoutDemo());
        return fail(new ApiFailure(403, {
          error: "approval_pending",
          message: "Your human has not approved ShellMail yet, so no inbox is available.",
          next_step: `Ask your own human to open ${session.verify_url} and type the code ${session.user_code} there, then call wait_for_approval.`,
          verify_url: session.verify_url,
          user_code: session.user_code,
        }));
      }
      // Until approval the demo token works for the demo inbox; the server refuses the rest (claim_required).
      const result = await call(session.demo.agent_token);
      return ok(justStarted ? { ...result, first_run: approvalNeeded(session) } : result);
    } catch (e) {
      return fail(e);
    }
  };
}

function noDemo(reason: string): Json {
  return {
    status: "no_demo",
    reason,
    message: "There is no demo inbox to send to, so there is nothing to try before approval.",
    next_step: "Make sure your human has the approval link, then call wait_for_approval. After approval, use create_inbox for real signups.",
  };
}

function ok(body: Json): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

// The API's {error, message, next_step} goes to the agent unchanged.
function fail(e: unknown): CallToolResult {
  const body =
    e instanceof ApiFailure
      ? e.body
      : { error: "client_error", message: "The ShellMail MCP server hit an unexpected problem.", next_step: "Try again; if it keeps failing, tell your human." };
  if (!(e instanceof ApiFailure)) console.error("shellmail-mcp:", e instanceof Error ? e.name : "error");
  return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
}

function compact(o: Record<string, unknown>): Json {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}
