<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/shellmail-lockup-dark-mode.svg">
  <img src=".github/assets/shellmail-lockup.svg" alt="ShellMail" width="300">
</picture>

### Give your agent an inbox, not the keys to everything.

Throwaway email inboxes for AI agents that are safe by default.<br>
Your agent gets the verification code. It never reads the email.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
![Status: early preview](https://img.shields.io/badge/status-early%20preview-orange.svg)
![Runs on Cloudflare Workers](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-f38020.svg)
![MCP server](https://img.shields.io/badge/MCP-server-8a63d2.svg)

[Quickstart](docs/quickstart.md) · [API reference](docs/api.md) · [MCP server](clients/mcp/README.md) · [Self-host](#self-host)

</div>

---

## Why ShellMail

Agents keep hitting the same wall: *"We sent a code to your email."* The usual fixes are risky. If you hand an
agent your own inbox, it can read your password resets and private mail. If you give it a full inbox of its
own, any stranger can email it instructions, and the agent reads them.

ShellMail takes a narrower route. The agent gets a fresh address for each signup, and the only things it can
take out of it are **the code or link it was waiting for**, and only from **the site it is signing up for**.

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant A as Your agent
    participant S as ShellMail
    participant Y as You
    participant W as The website

    A->>S: Start a session
    S-->>A: Approval link
    A->>Y: "Please approve me: open …/go/… and type WXYZ-BCDF"
    Y->>S: Open the link, type the code, sign in by email, press Approve
    A->>S: Create an inbox for github.com
    S-->>A: A fresh address, q2x7k3m5ab@…
    A->>W: Sign up with that address
    W->>S: "Your code is 84213567"
    S->>S: Check the sender really is github.com
    A->>S: wait_for_code
    S-->>A: 84213567
```

There's no signup form, no API key to paste, and no dashboard to set up first. You approve your agent once,
with one link.

## Get started

**Everyone:**

```sh
npx shellmail setup
```

It finds your agent apps (Claude Code, Claude Desktop, Codex, Cursor, VS Code, Gemini CLI and more), adds
ShellMail to the ones you pick, and has you approve your agent once in your browser.

**Claude Code:** `/plugin install shellmail --marketplace aaronbatchelder/shellmail-v2`

**Claude Desktop:** download [`shellmail.mcpb`](https://github.com/aaronbatchelder/shellmail-v2/releases/latest)
and open it.

**Any other MCP app:** the server is `npx -y shellmail-mcp`. The [MCP server README](clients/mcp/README.md#install)
has the command or config for each app.

**No MCP:** the [Quickstart](docs/quickstart.md) walks through the plain HTTP API with `curl`. It's five
requests from nothing to a code.

That's it. Then ask your agent:

> *"Sign up for an account on example.com using a ShellMail inbox."*

### What your agent sees

```json
{
  "status": "found",
  "from": "noreply@github.com",
  "sender_verified": true,
  "subject": "Your GitHub launch code",
  "code": "84213567",
  "link": null,
  "sender_check": "passed: verified sender on github.com"
}
```

That's it. There's no email body and no HTML, so there's nowhere for a hidden instruction to ride along.

## Safe by default

| | |
|---|---|
| 🔒 **Codes and links only** | In the default *Sandbox* profile the agent never reads an email body. The server pulls out the code or link and returns just that. |
| ✅ **Verified senders only** | A code counts only if the email carries a valid DKIM signature from its sender's domain, or passes DMARC for it, so forged senders are ignored. Lookalikes like `github-login.com` are ignored. |
| 🎯 **One site per inbox** | Every inbox is created `for` one site, like `github.com`, and only that site can put a code in it. |
| ☝️ **Each code once, only while waiting** | A code is handed over once, and only if it arrived while the agent was waiting for it (or within minutes of creating the inbox). |
| 🚫 **No sending** | The agent can't send, reply or forward. It can't be talked into emailing anyone. |
| 🙋 **A human approves every agent** | Each agent is approved by its person through a link, and you can revoke it any time. Your owner key is never given to an agent. |
| ⏳ **Short-lived by design** | Inboxes expire (24 hours by default), and their mail is deleted within about an hour. |
| 🕵️ **Little to leak** | No raw IPs, no message bodies in sessions, and rate limits keyed by hashes. See [Privacy](docs/privacy.md). |

## Agent tools

The MCP server gives your agent a small set of tools on purpose:

| Tool | What it does |
|---|---|
| `create_inbox` | A fresh address, tied to the one site it is for |
| `wait_for_code` | Waits up to 50 seconds and returns the code or link |
| `wait_for_email` / `list_emails` | Email details (sender, subject, extracted codes), never bodies |
| `list_inboxes` / `delete_inbox` | Housekeeping |
| `wait_for_approval` | Waits while you approve the agent |
| `send_demo_code` | A practice code, on servers that offer a demo inbox |

## Self-host

ShellMail is a single Cloudflare Worker with D1 (database), R2 (mail storage) and Email Routing. In outline:

1. Clone the repo and run `npm ci`.
2. Create a D1 database and an R2 bucket, and put their names and your mail `DOMAIN` in `wrangler.jsonc`.
3. Apply the migrations: `npx wrangler d1 migrations apply <db-name> --remote`.
4. Set the secrets: `RESEND_API_KEY` (sign-in emails), `RATE_KEY_SECRET`, and the two Turnstile keys.
5. `npm run deploy`, then point an Email Routing rule for your mail domain at the Worker.

Settings, limits and caveats are in the [deploy notes](docs/deploy.md) and the
[monitoring setup](docs/monitoring-setup.md). A self-hosted copy sends nothing to anyone unless you
[opt in to telemetry](docs/privacy.md#self-hosted-telemetry-opt-in).

## Documentation

| | |
|---|---|
| [Quickstart](docs/quickstart.md) | Your agent's first code in about 2 minutes |
| [API reference](docs/api.md) | Every endpoint, response and error |
| [MCP server](clients/mcp/README.md) | Install and configure for Claude Code, Claude Desktop, Codex, Cursor, VS Code and other MCP apps |
| [Agent skill](clients/skill/SKILL.md) | Instructions an agent can follow without MCP |
| [Privacy and telemetry](docs/privacy.md) | What is kept, for how long, and what is counted |
| [Deploy notes](docs/deploy.md) | Settings and limits for running your own |
| [Threat model](docs/threat-model.md) | What ShellMail defends against, and what it does not stop |
| [Security policy](SECURITY.md) | How to report a vulnerability |
| [Contributing](CONTRIBUTING.md) | Dev setup, safety invariants and pull requests |

## Roadmap

- [x] **Sandbox**: codes and links from verified senders
- [x] No-signup first run: approve your agent with one link
- [x] MCP server
- [ ] Publish the MCP server to npm and the MCP Registry
- [ ] **Reader**: let an agent read mail safely, through a quarantined reader
- [ ] **Safe sending with rules you set once**: mail clearly marked as from an agent, recipient rules and caps
- [ ] Receiving on your own domain
- [ ] Agent identity signatures

## Development

```sh
npm ci
npm test          # Vitest suite
npm run typecheck
npm run dev       # local Worker via wrangler dev
```

ShellMail 2 is a clean rewrite. [PROVENANCE.md](PROVENANCE.md) explains where it came from, and `research/`
holds the research behind the design.

## License

[Apache 2.0](LICENSE)
