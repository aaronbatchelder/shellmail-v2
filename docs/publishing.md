# Publishing the MCP server

A checklist for putting `@shellmail/mcp` (in `clients/mcp`) on npm, the official MCP Registry and the
MCP directories. Nothing here has been done yet. Each step is marked **owner** (needs your accounts,
logins or a decision) or **Claude can do** (a code or docs change, opened as a PR).

## Decide first

1. **owner**: Decide the production API address. The code default is still the placeholder
   `https://api.shellmail.ai` (`DEFAULT_API_URL` in `clients/mcp/src/config.ts`). Publishing with a
   placeholder means every `npx -y @shellmail/mcp` install points at it.
   **Claude can do**: change the default, the README table and the `server.json` variable description once decided.
2. **owner**: Decide whether the source repository will be public. `package.json` (`repository`,
   `homepage`, `bugs`), `server.json` (`repository`) and `glama.json` all point at
   `github.com/aaronbatchelder/shellmail-v2`. While it is private those links 404 for everyone else,
   and Glama, Cline and the Docker catalog cannot read the code at all.
3. **owner**: Confirm the registry name. We use `io.github.aaronbatchelder/shellmail` (in
   `package.json` `mcpName` and `server.json` `name`). The registry grants `io.github.<username>/*`
   to whoever logs in with that GitHub account, so no setup is needed. The alternative is
   `ai.shellmail/mcp`, which needs a DNS TXT record on the apex of `shellmail.ai` and
   `mcp-publisher login dns`. The name cannot be moved later without publishing a new server entry, so
   pick before the first publish. **Claude can do**: switch both files if you choose the DNS name.

## npm

4. **owner**: `npm login` as the account that will own the package.
5. **owner**: Create the `shellmail` organization on npmjs.com (free for public packages), or check you
   are a member of it. A scoped name like `@shellmail/mcp` can only be published by the scope's owner.
6. **owner**: In `clients/mcp/package.json`, delete the line `"private": true`. It is there so nothing is
   published by accident. **Claude can do** this in a PR if you ask, but merging it is your call.
7. **Claude can do**: Check the tarball: `cd clients/mcp && npm run build && npm pack --dry-run`. It should
   list only `LICENSE`, `README.md`, `package.json` and `dist/*.js`.
8. **owner**: Publish: `cd clients/mcp && npm publish --access public`. `prepublishOnly` runs typecheck,
   build and tests first. npm asks for your 2FA code. Consider `--provenance` when publishing from CI.
9. **Claude can do**: Smoke-test the published package: `npx -y @shellmail/mcp` starts and lists 8 tools
   with no settings.

## Official MCP Registry (registry.modelcontextprotocol.io)

The entry is `clients/mcp/server.json` (schema `2025-12-11`). The registry checks that the npm package
exists at that version and that its `mcpName` equals the `server.json` `name`, so this comes after npm.

10. **owner**: Install the publisher: `brew install mcp-publisher` (or the release binary from
    `github.com/modelcontextprotocol/registry/releases`).
11. **Claude can do**: `cd clients/mcp && mcp-publisher validate`. It needs no login. It passed when
    `server.json` was added.
12. **owner**: `mcp-publisher login github` (GitHub device flow, as `aaronbatchelder`).
13. **owner**: `cd clients/mcp && mcp-publisher publish`.
14. **Claude can do**: Check it is listed:
    `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.aaronbatchelder/shellmail"`.
15. **Claude can do**: On every release, bump `version` in `package.json`, `src/config.ts` (`VERSION`) and
    both `version` fields in `server.json` together. A test fails if they drift.

## Glama (glama.ai/mcp/servers)

16. **Claude can do**: `glama.json` at the repository root lists the maintainers (done).
17. **owner**: Once the repository is public, add or find the server on Glama, sign in with GitHub as
    `aaronbatchelder` and claim it. Glama reads `glama.json` to confirm you maintain it.
18. **owner**: In the claimed server's settings, set the build so Glama can start it. The server needs no
    settings to start and list its tools (a test checks this), so `npx -y @shellmail/mcp` (or a build from
    `clients/mcp`) is enough. Leave `SHELLMAIL_TOKEN` unset there.

## Other directories

Each of these wants the package on npm, and most want a public repository. Check each one's current
rules when you submit; they change often.

| Directory | What it needs | Who |
|---|---|---|
| Docker MCP Catalog (`docker/mcp-registry`) | A `Dockerfile` in the source repository, then a PR adding `servers/shellmail/server.yaml` (their `task wizard` generates it; Docker reviews every PR). In a container the saved token is lost on restart unless a volume is mounted at the config directory, so `server.yaml` should declare `SHELLMAIL_TOKEN` as a secret and `SHELLMAIL_API_URL` as config. | **Claude can do** the Dockerfile and `server.yaml` draft; **owner** opens the PR from a fork |
| Cline MCP Marketplace (`cline/mcp-marketplace`) | A submission issue with the repository URL (a nested `tree/main/clients/mcp` link is fine), a 400x400 PNG logo and a reason. They test that Cline can install it from the README alone; an optional `llms-install.md` helps. | **Claude can do** the `llms-install.md`; **owner** provides the logo and files the issue |
| mcp.so | The submit form on the site, with the repository or npm link and a short description. | **owner** |
| Smithery | Now part of Arcade, and focused on hosted servers. For a local stdio server, check whether it currently takes an MCPB bundle or a `smithery.yaml` start command. | **Claude can do** the config file once the format is confirmed; **owner** signs in and submits |

## Never do

- Run `npm publish` or `mcp-publisher publish` from an agent session. Those stay owner steps.
- Put a token, an email address or a personal URL in `server.json`, `glama.json` or the README.
