# Quickstart: your agent's first code in 2 minutes

ShellMail 2 gives your agent a throwaway inbox for signing up to sites. In the default **Sandbox** profile the
agent gets only the verification code or link from each email, and only from the site it is signing up for.
It never sees an email body and cannot send mail.

No signup and no API key: the agent starts a session, you click one link to approve it, and it is ready.

> `https://api.shellmail.ai` is a placeholder; the production host is not decided yet. Self-hosting? Use your
> Worker's URL. Full details are in the [API reference](api.md).

You need `curl` and `jq`.

## 1. Start a session (agent, 5 seconds)

```bash
export SHELLMAIL_URL=https://api.shellmail.ai
mkdir -p ~/.config/shellmail && chmod 700 ~/.config/shellmail

curl -s -X POST "$SHELLMAIL_URL/v2/start" \
  -H 'Content-Type: application/json' -H 'ShellMail-Client: cli/2.0.0' -d '{}' \
  > ~/.config/shellmail/session.json
chmod 600 ~/.config/shellmail/session.json

jq '{user_code, verify_url, demo_inbox: .demo.inbox_id}' ~/.config/shellmail/session.json
```

```json
{ "user_code": "WXYZ-BCDF", "verify_url": "https://api.shellmail.ai/go/WXYZ-BCDF", "demo_inbox": "ibx_..." }
```

The file holds the session secret and the agent token. Keep it private; print only what you need.

## 2. See it work with the demo inbox (agent, 10 seconds)

The demo inbox accepts mail only from ShellMail itself, so it is safe to try before anyone approves.

```bash
export SHELLMAIL_TOKEN=$(jq -r .demo.agent_token ~/.config/shellmail/session.json)
DEMO=$(jq -r .demo.inbox_id ~/.config/shellmail/session.json)

curl -s -X POST "$SHELLMAIL_URL/v2/demo/send" -H "Authorization: Bearer $SHELLMAIL_TOKEN"
curl -s "$SHELLMAIL_URL/v2/inboxes/$DEMO/code?wait=30" -H "Authorization: Bearer $SHELLMAIL_TOKEN" | jq '{code, sender_check}'
```

```json
{ "code": "482915", "sender_check": "passed: verified sender on ..." }
```

That is your agent's first code. (If `demo` was `null` in step 1, skip this step.)

## 3. Approve the agent (human, about a minute)

Open the `verify_url` in a browser and check that it shows the same `user_code`. Enter your email, open the
sign-in link ShellMail sends you, and press **Approve**.

- New to ShellMail? Approving creates your account and shows your **owner key** once. Save it in a password
  manager. It manages your agents; never give it to an agent.
- Already have an account? You will be asked to type the user code, and the agent joins your account.

## 4. Pick up the approval (agent)

```bash
SECRET=$(jq -r .session_secret ~/.config/shellmail/session.json)
curl -s -X POST "$SHELLMAIL_URL/v2/start/poll" -H 'Content-Type: application/json' \
  -d "{\"session_secret\": \"$SECRET\", \"wait\": 50}" --max-time 65 | jq '{status, approved_by}'
```

Repeat until `status` is `approved`. Check that `approved_by` (for example `a•••@example.com`) is your
address. If step 1 gave you no demo token, take it from this response: `jq -r .agent_token`.

## 5. A real signup

```bash
INBOX=$(curl -s -X POST "$SHELLMAIL_URL/v2/inboxes" -H "Authorization: Bearer $SHELLMAIL_TOKEN" \
  -H 'Content-Type: application/json' -d '{"for": "github.com"}')
echo "$INBOX" | jq '{inbox_id, address}'
# ... sign up on github.com with that address ...
curl -s "$SHELLMAIL_URL/v2/inboxes/$(echo "$INBOX" | jq -r .inbox_id)/code?wait=60" \
  -H "Authorization: Bearer $SHELLMAIL_TOKEN" --max-time 75 | jq '{code, link, sender_check}'
```

Always pass `for`: codes then count only from a verified sender on that site, so a lookalike phishing email
is ignored. If the call answers `504 timeout`, `409 ignored_*` or `422 no_code_found`, read `next_step` and
usually just call it again. Delete the inbox when you are done:

```bash
curl -s -X DELETE "$SHELLMAIL_URL/v2/inboxes/<inbox_id>" -H "Authorization: Bearer $SHELLMAIL_TOKEN"
```

## Using an agent framework instead

- **Agent skill.** [`clients/skill/SKILL.md`](../clients/skill/SKILL.md) teaches an agent (Claude Code,
  OpenClaw and similar) the steps above over plain HTTP, including what to tell you and the safety rules.
- **MCP server.** `@shellmail/mcp` will expose the same calls as MCP tools for any MCP-capable agent. It is
  being built in `clients/mcp` and is **not published yet**; until it is, use the skill or the HTTP calls
  above. Its own README will have the install line once it ships.

## Next

- [API reference](api.md): every endpoint, error and limit.
- [llms.txt](llms.txt): a one-page summary for language models.
