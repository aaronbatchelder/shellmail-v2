# Publishing the MCP server

A checklist for putting `@shellmail/mcp` (in `clients/mcp`) on npm, the official MCP Registry and the
MCP directories. Each step is marked **owner** (needs your accounts,
logins or a decision) or **Claude can do** (a code or docs change, opened as a PR).

## Decided

- Production API: `https://api.shellmail.ai` (`DEFAULT_API_URL` in `clients/mcp/src/config.ts`).
- The source repository is public, so the `repository`, `homepage` and `bugs` links in `package.json`,
  `server.json` and `glama.json` work for everyone.
- Registry name: `ai.shellmail/shellmail` (`mcpName` in `package.json`, `name` in `server.json`). The
  registry grants the `ai.shellmail/*` namespace to whoever proves control of `shellmail.ai` with a DNS TXT
  record (steps 10 to 13). The name cannot be moved later without publishing a new server entry.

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
11. **Claude can do**: `cd clients/mcp && mcp-publisher validate`. It needs no login.
12. **owner**: Prove control of `shellmail.ai` once. Make a signing key and keep it out of the repository
    (a password manager is a good home for it):

    ```sh
    openssl genpkey -algorithm Ed25519 -out shellmail-registry-key.pem
    echo "v=MCPv1; k=ed25519; p=$(openssl pkey -in shellmail-registry-key.pem -pubout -outform DER | tail -c 32 | base64)"
    ```

    Add the printed line as a TXT record on the apex of `shellmail.ai` (name `@`) in Cloudflare DNS. It holds
    only the public key. Then log in with the private key:

    ```sh
    mcp-publisher login dns --domain shellmail.ai \
      --private-key "$(openssl pkey -in shellmail-registry-key.pem -noout -text | grep -A3 "priv:" | tail -n +2 | tr -d ' :\n')"
    ```
13. **owner**: `cd clients/mcp && mcp-publisher publish`.
14. **Claude can do**: Check it is listed:
    `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=ai.shellmail/shellmail"`.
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
