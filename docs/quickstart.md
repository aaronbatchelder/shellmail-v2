# Quickstart: your agent's first code in 2 minutes

ShellMail 2 gives your agent a throwaway inbox for signing up to sites. In the default **Sandbox** profile the
agent gets only the verification code or link from each email, and only from the site it is signing up for.
It never sees an email body and cannot send mail.

No signup form and no API key: the agent starts a session, you approve it with one link, and it is ready.

> `https://api.shellmail.ai` is a placeholder; the production host is not decided yet. Self-hosting? Use your
> Worker's URL. Full details are in the [API reference](api.md).

Using Claude Code, Claude Desktop or Cursor? The [MCP server](#using-the-mcp-server) does all of this for
you. Otherwise you need `curl` and `jq`.

## 1. Start a session (agent)

```bash
export SHELLMAIL_URL=https://api.shellmail.ai
S=~/.config/shellmail; mkdir -p $S && chmod 700 $S

curl -s -X POST "$SHELLMAIL_URL/v2/start" \
  -H 'Content-Type: application/json' -H 'ShellMail-Client: cli/2.0.0' -d '{}' > $S/session.json
chmod 600 $S/session.json

jq '{user_code, verify_url}' $S/session.json
```

```json
{ "user_code": "WXYZ-BCDF", "verify_url": "https://api.shellmail.ai/go/7kq2xv4mz3hd5npw6rbt2yfj4cs3ga5e" }
```

`session.json` holds the session secret, which collects your token. Keep it private; print only what you need.

## 2. Approve the agent (human, about a minute)

Open the `verify_url` in a browser and type the `user_code` your agent shows, with your email. The page never
shows the code itself. Open the sign-in link ShellMail sends you, type the code again, and press **Approve**.
Keep the link and the code to yourself: together they approve the agent.

- New to ShellMail? Approving creates your account and shows your **owner key** once. Save it in a password
  manager. It manages your agents; never give it to an agent.
- Already have an account? The agent joins your account; your owner key is unchanged.

## 3. Collect the token (agent)

Run this until `status` is `approved` (each call waits up to 50 seconds):

```bash
curl -s -X POST "$SHELLMAIL_URL/v2/start/poll" -H 'Content-Type: application/json' --max-time 60 \
  -d "{\"session_secret\": \"$(jq -r .session_secret $S/session.json)\", \"wait\": 50}" > $S/poll.json
jq '{status, approved_by}' $S/poll.json
```

```json
{ "status": "approved", "approved_by": "a•••@example.com" }
```

Check that `approved_by` is your address, then save the token:

```bash
jq -r .agent_token $S/poll.json > $S/token && chmod 600 $S/token && rm $S/poll.json
export SHELLMAIL_TOKEN=$(cat $S/token)
curl -s "$SHELLMAIL_URL/v2/me" -H "Authorization: Bearer $SHELLMAIL_TOKEN" | jq '{status, owner}'
```

## 4. Create an inbox and sign up

```bash
curl -s -X POST "$SHELLMAIL_URL/v2/inboxes" -H "Authorization: Bearer $SHELLMAIL_TOKEN" \
  -H 'Content-Type: application/json' -d '{"for": "github.com"}' > $S/inbox.json
jq '{inbox_id, address}' $S/inbox.json
```

Always pass `for`, the site you are signing up for: codes then count only from a verified sender on that site,
so a lookalike phishing email is ignored. Now sign up on that site with `address`.

## 5. Wait for the code

```bash
curl -s "$SHELLMAIL_URL/v2/inboxes/$(jq -r .inbox_id $S/inbox.json)/code?wait=50" \
  -H "Authorization: Bearer $SHELLMAIL_TOKEN" --max-time 60 | jq '{status, code, link, sender_check, next_step}'
```

```json
{ "status": "found", "code": "84213567", "link": null, "sender_check": "passed: verified sender on github.com", "next_step": null }
```

That is your agent's first code.

- `"status": "waiting"`: nothing yet. Run it again.
- `409 ignored_*`: ShellMail blocked a suspicious email. Run it again to keep waiting for the real one.
- `409 arrived_unrequested`: the email came long after you created the inbox or last waited. Ask the site to
  resend, then run it again.
- `409 held_for_owner`: the email asks to approve a new device or sign-in, an app's access, or an account
  change. Only you (the human) should act on it: review it in your ShellMail account (with your owner key,
  `GET /v2/owner/inboxes` lists held mail and `GET /v2/emails/{email_id}/raw` downloads it). You also get a
  daily email when mail is held.

Each code is returned once: running it again after `found` waits for a new email. Mail counts if it arrives
while you wait, or within 15 minutes of creating the inbox or your last wait.
- Anything else: read `next_step`.

When you are done, delete the inbox:

```bash
curl -s -X DELETE "$SHELLMAIL_URL/v2/inboxes/$(jq -r .inbox_id $S/inbox.json)" -H "Authorization: Bearer $SHELLMAIL_TOKEN"
```

## Using the MCP server

`@shellmail/mcp` is a local stdio MCP server that does the steps above as tools, including the first-run
approval. It is **not published to npm yet**, so build it from this repository first:

```sh
cd clients/mcp
npm ci
npm run build
```

Then add it to your agent, replacing `/path/to/shellmail-v2` with your copy of the repository.

Claude Code:

```sh
claude mcp add shellmail --scope user -- node /path/to/shellmail-v2/clients/mcp/dist/index.js
```

Claude Desktop (`claude_desktop_config.json`) or Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "shellmail": {
      "command": "node",
      "args": ["/path/to/shellmail-v2/clients/mcp/dist/index.js"]
    }
  }
}
```

Set `SHELLMAIL_API_URL` in an `env` block (or `claude mcp add shellmail -e SHELLMAIL_API_URL=...`) to use your
own server, or `SHELLMAIL_TOKEN` to use a token you already have.

On the first tool call with no token, the server starts a session and the tool result tells your agent which
link and code to give you. The agent then calls `wait_for_approval` until you approve. The token is saved to
`~/.config/shellmail/token` and never shown to the model.

| Tool | Use it when |
|---|---|
| `create_inbox` | A site asks for an email address. `for` (the site's domain) is required |
| `wait_for_code` | You just gave a site the address and need its code or link |
| `wait_for_email` | You expect an email that may have no code, or want to watch for more |
| `list_emails` | You want to see what has already arrived, without waiting |
| `list_inboxes` | You need the id of an inbox you made earlier |
| `delete_inbox` | The signup is done |
| `wait_for_approval` | First run: after giving your human the approval link |
| `send_demo_code` | First run, on servers with demo inboxes only |

Details: [`clients/mcp/README.md`](../clients/mcp/README.md).

## Other ways in

- **Agent skill.** [`clients/skill/SKILL.md`](../clients/skill/SKILL.md) teaches an agent (Claude Code,
  OpenClaw and similar) the HTTP steps above, including what to tell you and the safety rules.
- **Demo inboxes (self-hosting).** A self-hosted server with `TRY_DOMAIN` set also hands out a one-hour demo
  inbox in step 1, which receives only ShellMail's own test code, so an agent can try the flow before anyone
  approves it. The hosted service does not offer this. See the [API reference](api.md#optional-the-demo-inbox-self-hosted-servers).

## Next

- [API reference](api.md): every endpoint, error and limit.
- [llms.txt](llms.txt): a one-page summary for language models.
