# ShellMail MCP server

Disposable email inboxes for your agent, over MCP. The agent gets verification codes and links from
verified senders. It never gets an email body, and it cannot send email.

This is a local stdio server (`shellmail-mcp`). It needs Node.js 20 or later. It works with no settings: the
first tool call walks you through approval (see [First run](#first-run-no-signup)).

## Install

### The easy way

```sh
npx shellmail setup
```

Setup finds the agent apps on your computer and adds ShellMail to the ones you pick. Then it asks you to approve
your agent once, in your browser. Every app on the computer shares that approval, so none of them asks again.
Restart any app it lists, then ask your agent: *"Sign up for example.com using a ShellMail inbox."*

It knows Claude Code, Claude Desktop, Codex (CLI, IDE extension and the ChatGPT desktop app), Cursor, VS Code,
GitHub Copilot CLI, Gemini CLI, Devin Desktop (formerly Windsurf), Cline, Kiro, OpenCode and Amp. It runs each
app's own `mcp add` command where there is one. Otherwise it adds one entry to the app's JSON config, after
saving a `.bak` copy, and leaves a file it can't read as plain JSON alone. Run `npx shellmail setup --help` for
options.

### By hand

The server is `npx -y shellmail-mcp`. It needs Node.js 20 or later and no settings. The first time your agent
uses it, it gives you an approval link and code.

**Claude Code**: install the plugin, which also teaches Claude when and how to use ShellMail:

```sh
/plugin install shellmail --marketplace aaronbatchelder/shellmail-v2
```

or add just the server: `claude mcp add shellmail --scope user -- npx -y shellmail-mcp`

**Claude Desktop**: download `shellmail.mcpb` from the
[latest release](https://github.com/aaronbatchelder/shellmail-v2/releases/latest) and open it. Or add the JSON
below to `claude_desktop_config.json` (Settings, Developer, Edit Config).

**Apps with an add command:**

| App | Command |
|---|---|
| Codex (CLI, IDE extension, ChatGPT desktop) | `codex mcp add shellmail -- npx -y shellmail-mcp` |
| VS Code (GitHub Copilot) | `code --add-mcp '{"name":"shellmail","type":"stdio","command":"npx","args":["-y","shellmail-mcp"]}'` |
| GitHub Copilot CLI | `copilot mcp add shellmail -- npx -y shellmail-mcp` |
| Gemini CLI | `gemini mcp add -s user shellmail npx -y shellmail-mcp` |
| Devin CLI | `devin mcp add shellmail -s user -- npx -y shellmail-mcp` |
| Cline | `cline mcp add shellmail --yes -- npx -y shellmail-mcp` |
| OpenCode | `opencode mcp add shellmail --global -- npx -y shellmail-mcp` |
| Amp | `amp mcp add shellmail -- npx -y shellmail-mcp` |

**Apps with a JSON config**: add this:

```json
{
  "mcpServers": {
    "shellmail": {
      "command": "npx",
      "args": ["-y", "shellmail-mcp"]
    }
  }
}
```

| App | File |
|---|---|
| Claude Desktop | `claude_desktop_config.json` |
| Cursor | `~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project |
| Devin Desktop (formerly Windsurf) | `~/.config/devin/mcp_config.json` (Windows: `%APPDATA%\devin\mcp_config.json`) |
| Kiro | `~/.kiro/settings/mcp.json` |
| Roo Code | `.roo/mcp.json`, or "Edit Global MCP" |
| JetBrains AI Assistant, Junie | Settings, Tools, AI Assistant (or Junie), MCP: add, then paste it |
| Warp | `~/.warp/.mcp.json` |
| LM Studio | `~/.lmstudio/mcp.json` |

On Windows, desktop apps may need `"command": "cmd"` and `"args": ["/c", "npx", "-y", "shellmail-mcp"]`.

Zed uses `"context_servers"` in its settings, Goose uses `goose configure` (a command-line extension running
`npx -y shellmail-mcp`), and Continue reads `.continue/mcpServers/shellmail.yaml`. Each app's MCP docs show
the exact shape.

**ChatGPT, claude.ai, the Gemini app and other web apps** can only connect to MCP servers on the internet.
A hosted ShellMail MCP endpoint is planned; until then, use one of the apps above.

### From this repository

To run a build of your own: `cd clients/mcp && npm ci && npm run build`. Then use
`node /path/to/shellmail-v2/clients/mcp/dist/index.js` wherever the snippets above say `npx -y shellmail-mcp`.
`node dist/index.js setup --local` points your apps at that build.

To point at your own server, or use a token you already have, add an `env` block to any of these, for example
`"env": { "SHELLMAIL_API_URL": "https://mail.example.com" }`. With Claude Code, put
`-e SHELLMAIL_API_URL=https://mail.example.com` before the `--`.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `SHELLMAIL_API_URL` | `https://api.shellmail.ai` (placeholder) | The ShellMail server. Set it to your own Worker's URL if you self-host. |
| `SHELLMAIL_TOKEN` | none | An agent token (`sma_...`). When set, it is always used, and the first-run flow below never runs. |
| `SHELLMAIL_CONFIG_DIR` | `$XDG_CONFIG_HOME/shellmail`, else `~/.config/shellmail` | Where the stored token lives. |

## First run: no signup

With no token, the first tool call starts setup (`POST /v2/start`):

1. The tool result gives the agent an approval link and a short code, and tells it to pass both to you.
2. You open the link, type the code your agent shows (the page never shows it) and your own email (the agent
   cannot fill it in), then approve from the sign-in email ShellMail sends you, typing the code again.
3. The agent calls `wait_for_approval` until you approve. It then tells you which account it joined
   (shown masked, like `a•••@example.com`).
4. The MCP server saves the agent token to `~/.config/shellmail/token`, readable only by you (folder `0700`,
   file `0600`). Until approval, a pending session is kept next to it in `session.json`, also `0600`.

Approval keeps the same token: nothing new is issued. If the setup result included a demo inbox (only
some servers offer one; the hosted service does not), the agent can try it before approval with
`send_demo_code`, then `wait_for_code`. That inbox only accepts ShellMail's own demo code, so it is useless
for real signups. Without one, `send_demo_code` just says there is no demo.

If the setup session expires before the agent has checked it, the MCP server asks `GET /v2/me` whether
the token was approved before forgetting anything.

The token and the session secret are never put in a tool result, so they never enter the model's context.
To start over, delete the `token` file. If the server refuses a saved token (because it was revoked, or
the setup was never approved and expired), the MCP server deletes the file and the agent is told how to start again.

## Tools

| Tool | Use it when | Calls |
|---|---|---|
| `create_inbox` | A site asks for an email address. `for` (the site's domain) is required; `any_sender: true` with `for: null` is a discouraged opt-out. `keep: true` for a site you come back to. | `POST /v2/inboxes` |
| `wait_for_code` | You just gave a site the address and need its code or link. | `GET /v2/inboxes/{id}/code?wait=` |
| `wait_for_email` | You expect an email that may have no code, or want to watch for more. | `GET /v2/inboxes/{id}/emails?wait=` |
| `list_emails` | You want to see what has already arrived, without waiting. | `GET /v2/inboxes/{id}/emails` |
| `list_inboxes` | You need the id of an inbox you made earlier. | `GET /v2/inboxes` |
| `delete_inbox` | The signup is done. | `DELETE /v2/inboxes/{id}` |
| `wait_for_approval` | First run: after giving your human the approval link. With a token already set, reports whether it is approved. | `POST /v2/start/poll`, `GET /v2/me` |
| `send_demo_code` | First run: to try the demo inbox before approval. | `POST /v2/demo/send` |

Waits are capped at 50 seconds, by the server and the client, because many MCP clients give up on a tool
call after 60. When `wait_for_code` ends with nothing, it answers `status: "waiting"` (not an error), and the
agent calls it again.

Errors come back exactly as the API sends them, `{error, message, next_step}`, so the agent always gets a
next step. The client never rewrites them. For example, an owner may create only 2 inboxes per site in 30
days (`site_cap_reached`, with `retry_after_s`) and hold 10 at once (`inbox_cap_reached`): the `next_step`
tells the agent to reuse its inbox for that site, or to delete one it no longer needs. A site that asked not
to get ShellMail addresses answers `site_opted_out`, whose `next_step` tells the agent to ask you to sign up
with your own email. A `create_inbox` result may carry a `warning` when a site's recent inboxes mostly got no
mail from it: the site may be refusing ShellMail addresses, so if no code comes, use your own email.

Each code or link is handed over once, and only if it arrived while the agent was waiting (or within 15
minutes of creating the inbox or its last wait); otherwise `wait_for_code` answers `arrived_unrequested`
and the agent asks the site to resend. Mail that asks to approve a new device or sign-in, an app's access,
or an account change is held for you: the agent gets `held_for_owner` with the `email_id`, never its code or
link, and is told to hand it to you.

## What the agent can and cannot see

The server enforces all of this. The MCP server only passes on what the API returns.

**It can see:**
- Inbox addresses, ids, the site each inbox is for, and when they expire.
- For mail from a verified sender on the inbox's site: the code or link (once), the sender's address and
  domain, the subject, and safety flags. Never the code or link of mail held for you.
- For any other mail: that it arrived, the sender's site, and why it was withheld. Never what it says.

**It cannot:**
- Read an email body. A Sandbox token has no route that returns one.
- Send email, change its own permissions, or see your owner key.
- See your email address. After approval it gets only the masked form, so it can tell you which account it joined.

## What is sent to ShellMail

Every request carries `ShellMail-Client: mcp/<version>`, so the service can count installs, first inboxes
and first codes by channel. Its counters keep only the channel name, `mcp`; the setup record also keeps
`mcp/<version>`, which your approval page shows so you can see which client asked. Nothing about you or
your machine is sent: no name, email, hostname or path.

## Development

```sh
npm test          # Vitest, against a mocked fetch (also builds dist/ for the stdio start-up test)
npm run typecheck
npm run build
```

## Publishing

`package.json` keeps `"private": true` until the first release so nothing is published by accident; removing
that line is the owner's step. `npm publish` runs
`prepublishOnly` (typecheck, build, test) first, and the tarball holds only `dist/`, this README,
`LICENSE` and `package.json`. `server.json` (the MCP Registry entry) and `mcpName` in `package.json`
must keep the same name and version. The full checklist is in [docs/publishing.md](https://github.com/aaronbatchelder/shellmail-v2/blob/main/docs/publishing.md).

Licensed under Apache 2.0.
