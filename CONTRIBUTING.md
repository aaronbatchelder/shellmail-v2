# Contributing to ShellMail

Thanks for helping. ShellMail is a small, security-focused project, so the bar for changes that touch mail
handling is high, and the bar for docs fixes, tests and clear bug reports is low. All of them are welcome.

**Found a security problem?** Do not open an issue or a pull request. Follow [SECURITY.md](SECURITY.md).

## Getting set up

You need Node.js 22.12 or later and npm.

```sh
npm ci
npm test            # the Vitest suite, run inside workerd with the D1 migrations applied
npm run typecheck   # tsc --noEmit
npm run test:scripts  # tests for the small Node scripts in scripts/
```

The tests need no Cloudflare account and no secrets: `vitest.config.ts` gives them an in-memory mailer, test
domains and a test rate-limit key.

To run one file, or the tests whose name matches a pattern:

```sh
npx vitest run test/auth-results.test.ts
npx vitest run -t "recipient"
npx vitest            # watch mode
```

To run the Worker locally:

```sh
npm run dev           # wrangler dev
```

`wrangler.jsonc` is set up for a real deployment (it uses the Resend mailer). For local work, put overrides in
a `.dev.vars` file, which git ignores, for example `MAILER_MODE=memory` and any `RATE_KEY_SECRET`, and apply
the migrations to the local database with `npx wrangler d1 migrations apply shellmail-v2 --local`. Never put
real keys in `wrangler.jsonc`.

The MCP client is its own package with its own lockfile:

```sh
cd clients/mcp
npm ci
npm test
npm run typecheck
npm run build
```

CI runs `npm ci`, `npm run typecheck` and `npm test` for the Worker, and the same plus `npm run build` for
`clients/mcp`, on every pull request. CI never deploys.

## Where things live

| Path | What |
|---|---|
| `src/inbound/` | The inbound pipeline: parsing, sender verification (`auth-results.ts`), hidden-text removal, code and link extraction, flags |
| `src/api/` | The HTTP API and the `/go` approval pages |
| `src/policy.ts` | Routes, credentials and profiles. Deny by default |
| `src/retention.ts`, `src/purge.ts` | Hourly cleanup |
| `migrations/` | D1 schema. Add a new numbered file; never edit an applied one |
| `test/` | Vitest tests, one file per area |
| `clients/mcp/`, `clients/skill/` | The MCP server and the agent skill |
| `docs/` | API reference, privacy, deploy notes, threat model, design spec and plans |
| `research/` | The research behind the design, with its data |

## Original work only

ShellMail 2 is a clean rewrite. Read [PROVENANCE.md](PROVENANCE.md).

- Contributions must be your own original work.
- Do not copy code from ShellMail v1, from the project v1 was forked from, or from any other project, unless
  its license is compatible with Apache 2.0 and you say so in the pull request. Then keep its copyright and
  license notice and add it to `PROVENANCE.md`.
- Ideas and public interfaces are fine to carry over. Source code is not.
- The same goes for test data: say where any sample email or dataset came from and under what license.

## License

ShellMail is licensed under [Apache 2.0](LICENSE). By contributing you agree that your contribution is
licensed under the same terms ("inbound = outbound", as in section 5 of the license). There is no CLA, and a
`Signed-off-by` line is not required.

## Safety invariants

Every pull request must keep these true. If a change has to touch one of them, say so at the top of the pull
request and explain why.

- [ ] **Sandbox never returns a body.** No agent-facing response, error, `next_step` or MCP tool result
      contains email body text. Sender-written fields are limited to what [docs/api.md](docs/api.md#message-views)
      lists, and only for verified mail.
- [ ] **Codes and links only from verified senders.** A code or link is returned only when the sender passes
      the check in `src/inbound/auth-results.ts`, and, when the inbox has `for` (or the call passes
      `from_domain`), only from that site. Links on another domain are never returned.
- [ ] **Never trust DMARC or SPF alone.** Verification rests on an aligned DKIM signature, pinned to one
      `DKIM-Signature` header, that covers From and To, with the To naming the inbox. Do not add a path that
      marks mail verified from SPF, from a header below the topmost `Authentication-Results`, or from an ARC
      chain, and do not loosen the guard that refuses a DMARC result sender text could have been echoed into
      (see [docs/follow-ups.md](docs/follow-ups.md) before touching it).
- [ ] **Fail closed.** Mail that cannot be parsed or checked is stored with nothing extracted, and a missing
      secret or setting refuses the request rather than falling back to something weaker.
- [ ] **No new raw IP or email storage.** Rate limits use HMAC keys. Do not add a column, log line, metric or
      audit field that holds a raw IP address, an email address or message content, beyond what is already
      stored and documented.
      Update [docs/privacy.md](docs/privacy.md) if what is kept changes at all.
- [ ] **No secrets or content in logs.** Logs, Sentry events, metrics and audit entries hold ids, domains,
      counts and error names only. Never tokens, owner keys, session secrets, codes, links, subjects or
      addresses.
- [ ] **The owner key never reaches an agent.** No agent endpoint, MCP tool or error ever returns one.
- [ ] **Deny by default.** A new route needs an explicit rule in `src/policy.ts`; a new profile, tier or rule
      kind must be refused until something allows it.
- [ ] **Tests for every safety change.** A fix to anything above comes with a test that fails without it.
      A new bypass you close gets a regression test with the attacking message.

## Using coding agents

You are welcome to use coding agents to write code, tests or docs. The person who opens the pull request is
responsible for it: read every line, run the tests yourself, and be ready to explain the change in review.
Make sure the agent did not paste in code from elsewhere (see [Original work only](#original-work-only)).

Agent-written pull requests get the same review as any other. Changes to `src/inbound/` or `src/policy.ts`
get extra scrutiny, whoever wrote them.

## Pull requests

- Open an issue first for anything large, a new feature, or a change to a safety rule, so we can agree on the
  approach before you write it.
- Keep each pull request to one change. Small ones are reviewed faster.
- Branch from `main`, and rebase on it before asking for review.
- `npm test` and `npm run typecheck` must pass (and the `clients/mcp` checks, if you touched it).
- Update the docs in the same pull request when behaviour changes: [docs/api.md](docs/api.md) for anything an
  agent sees, [docs/privacy.md](docs/privacy.md) for anything stored, [docs/deploy.md](docs/deploy.md) for
  new settings or migrations, and the [threat model](docs/threat-model.md) for any change to a mitigation or
  limit.
- Do not include real email, real codes, tokens or anyone's personal data in tests or fixtures. Use
  `*.test` / `*.example` domains and made-up values.
- In the description, say what changed, why, how you tested it, and which safety invariants it touches.

### Commit messages

Look at `git log` for the style. In short:

- One line, imperative, plain English, saying what the change does: `Refuse links with a nonstandard port`,
  `Keep approved sessions pollable for 7 days after approval`.
- Docs-only changes may start with `docs:` (or `docs(plan):` for plans).
- Add a body when the reason is not obvious from the diff.

## Reporting bugs and asking for features

Use GitHub issues. For a bug, include what you did, what you expected and what happened, the commit or
version, and whether it was the hosted service or a self-hosted copy. Leave out real tokens, codes and
email content.
