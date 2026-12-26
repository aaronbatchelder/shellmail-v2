# Provenance

ShellMail v2 is a new codebase, started 2026-12-24 in a fresh repository with no shared history.

It is reimplemented from a written behavior specification (`docs/`), not from the code of ShellMail v1 or of the project v1 was forked from. Ideas and public interfaces (an inbox API, verification-code extraction, Cloudflare Workers with D1) are carried forward; source code is not.

The v1 compatibility paths (phase 2) were written from v1's public documentation only: https://shellmail.ai/openapi.json, https://shellmail.ai/llms.txt, the shellmail.ai homepage, the npm READMEs of `@shellmail/sdk` and `shellmail-mcp`, and the API table of the published ClawHub skill. Neither v1's source nor the code inside its npm packages was read; the published v1 clients are only run, as black boxes, against staging. `docs/v1-contract.md` lists the sources and every point where they are silent. The migration reads v1's data through owner-written SQL (`v1-mapping.json`, kept out of the repository), not v1's code.

Third-party material:
- `research/data/llmail40-attacks.json`: 40 attack emails sampled from Microsoft's LLMail-Inject dataset (MIT license; Abdelnabi et al., arXiv 2506.09956).
