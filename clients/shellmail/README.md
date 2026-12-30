# shellmail

Safe, disposable inboxes for AI agents. Your agent gets the verification code or link it was waiting for,
never the email itself.

```sh
npx shellmail setup
```

That finds the agent apps on your computer (Claude Code, Claude Desktop, Codex, Cursor, VS Code, Gemini CLI and
more), adds ShellMail to the ones you pick, and asks you to approve your agent once, in your browser. Then ask
your agent: *"Sign up for example.com using a ShellMail inbox."*

This package is a short name for [`shellmail-mcp`](https://www.npmjs.com/package/shellmail-mcp), the MCP server.
Docs, other install options and the source: https://github.com/aaronbatchelder/shellmail-v2

Looking for ShellMail v1? Pin `shellmail@1`.
