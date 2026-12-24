# Provenance

ShellMail v2 is a new codebase, started 2026-12-24 in a fresh repository with no shared history.

It is reimplemented from a written behavior specification (`docs/`), not from the code of ShellMail v1 or of the project v1 was forked from. Ideas and public interfaces (an inbox API, verification-code extraction, Cloudflare Workers with D1) are carried forward; source code is not.

Third-party material:
- `research/data/llmail40-attacks.json`: 40 attack emails sampled from Microsoft's LLMail-Inject dataset (MIT license; Abdelnabi et al., arXiv 2506.09956).
