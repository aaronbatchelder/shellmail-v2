# Publishing the MCP server

A checklist for putting `shellmail-mcp` (in `clients/mcp`) on npm, the official MCP Registry and the
MCP directories. Each step is marked **owner** (needs your accounts,
logins or a decision) or **Claude can do** (a code or docs change, opened as a PR).

## Decided

- Production API: `https://api.shellmail.ai` (`DEFAULT_API_URL` in `clients/mcp/src/config.ts`).
- The source repository is public, so the `repository`, `homepage` and `bugs` links in `package.json`,
  `server.json` and `glama.json` work for everyone.
- Registry name: `ai.shellmail/shellmail` (`mcpName` in `package.json`, `name` in `server.json`). The
  registry grants the `ai.shellmail/*` namespace to whoever proves control of `shellmail.ai` with a DNS TXT
  record (steps 9 to 12). The name cannot be moved later without publishing a new server entry.

## npm

Two packages, both owned by the npm account that already publishes ShellMail v1 under the same names:
`shellmail-mcp` (the MCP server and `setup`, in `clients/mcp`) and `shellmail` (the short `npx shellmail setup`
name, in `clients/shellmail`). v2 starts at 2.0.0. Anyone who pinned v1 (`shellmail-mcp@1`, `shellmail@1`)
keeps it; an unpinned `npx -y shellmail-mcp` moves to v2, which explains itself if it is given a v1 token.

4. **owner**: `npm login` as that account.
5. **owner**: In `clients/mcp/package.json` and `clients/shellmail/package.json`, delete `"private": true`.
   It is there so nothing is published by accident. **Claude can do** this in a PR if you ask.
6. **Claude can do**: Check the tarballs: `npm pack --dry-run` in each folder. `shellmail-mcp` lists only
   `LICENSE`, `README.md`, `package.json` and `dist/**/*.js`; `shellmail` lists `bin.js`, `LICENSE`, `README.md`
   and `package.json`.
7. **owner**: Publish the server first, then the short name, which depends on it:
   `cd clients/mcp && npm publish`, then `cd ../shellmail && npm publish`. `prepublishOnly` runs typecheck, build
   and tests first. npm asks for your 2FA code.
8. **Claude can do**: Smoke-test: `npx -y shellmail-mcp` starts and lists 8 tools with no settings, and
   `npx shellmail setup --help` prints its options.

## Claude Desktop bundle and Claude Code plugin

- **Claude can do**: `cd clients/mcp && npm run build:mcpb` builds `shellmail.mcpb` (not committed).
- **owner**: Create a GitHub release for the version and attach `shellmail.mcpb`. The README links to
  `releases/latest`.
- The Claude Code plugin is `plugins/shellmail`, listed by `.claude-plugin/marketplace.json` at the repository
  root. It works as soon as it is on `main`: `/plugin install shellmail --marketplace aaronbatchelder/shellmail-v2`.
  It starts `npx -y shellmail-mcp`, so it needs step 7 first. Raise `version` in its `plugin.json` with each
  release. Check it with `claude plugin validate ./plugins/shellmail`.

## Official MCP Registry (registry.modelcontextprotocol.io)

The entry is `clients/mcp/server.json` (schema `2025-12-11`). The registry checks that the npm package
exists at that version and that its `mcpName` equals the `server.json` `name`, so this comes after npm.

9. **owner**: Install the publisher: `brew install mcp-publisher` (or the release binary from
    `github.com/modelcontextprotocol/registry/releases`).
10. **Claude can do**: `cd clients/mcp && mcp-publisher validate`. It needs no login.
11. **owner**: Prove control of `shellmail.ai` once. Make a signing key and keep it out of the repository
    (a password manager is a good home for it):

    ```sh
    openssl genpkey -algorithm Ed25519 -out shellmail-registry-key.pem
    echo "v=MCPv1; k=ed25519; p=$(openssl pkey -in shellmail-registry-key.pem -pubout -outform DER | tail -c 32 | base64)"
    ```

    Add the printed line as a second TXT record on the apex of `shellmail.ai` (name `@`, not a subdomain) in
    Cloudflare DNS, next to the existing SPF record, which stays. It holds only the public key. The key needs
    OpenSSL 3 (Homebrew's `openssl`); the LibreSSL that ships with macOS cannot make Ed25519 keys. Then log in with the private key:

    ```sh
    MCP_PRIVATE_KEY="$(openssl pkey -in shellmail-registry-key.pem -noout -text | grep -A3 "priv:" | tail -n +2 | tr -d ' :\n')" \
      mcp-publisher login dns --domain shellmail.ai
    ```
12. **owner**: `cd clients/mcp && mcp-publisher publish`.
13. **Claude can do**: Check it is listed:
    `curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=ai.shellmail/shellmail"`.
14. **Claude can do**: On every release, bump `version` in `package.json`, `src/config.ts` (`VERSION`) and
    both `version` fields in `server.json` together. A test fails if they drift.

## Glama (glama.ai/mcp/servers)

15. **Claude can do**: `glama.json` at the repository root lists the maintainers (done).
16. **owner**: Once the repository is public, add or find the server on Glama, sign in with GitHub as
    `aaronbatchelder` and claim it. Glama reads `glama.json` to confirm you maintain it.
17. **owner**: In the claimed server's settings, set the build so Glama can start it. The server needs no
    settings to start and list its tools (a test checks this), so `npx -y shellmail-mcp` (or a build from
    `clients/mcp`) is enough. Leave `SHELLMAIL_TOKEN` unset there.

## Other directories

Each of these wants the package on npm, and most want a public repository. Check each one's current
rules when you submit; they change often.

| Directory | What it needs | Who |
|---|---|---|
| Docker MCP Catalog | Closed to new submissions (`docker/mcp-registry` was archived in December 2026). | none |
| Cline MCP Marketplace (`cline/mcp-marketplace`) | A submission issue with the repository URL (a nested `tree/main/clients/mcp` link is fine), a 400x400 PNG logo and a reason. They test that Cline can install it from the README alone; an optional `llms-install.md` helps. | **Claude can do** the `llms-install.md`; **owner** provides the logo and files the issue |
| mcp.so | The submit form on the site, with the repository or npm link and a short description. | **owner** |
| Smithery | Read-only directory now; it no longer takes new servers. | none |
| PulseMCP | Copies entries from the official MCP Registry; nothing to submit. | none |

## Never do

- Run `npm publish` or `mcp-publisher publish` from an agent session. Those stay owner steps.
- Put a token, an email address or a personal URL in `server.json`, `glama.json` or the README.
