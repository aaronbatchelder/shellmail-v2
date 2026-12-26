# ShellMail v2 Phase 2 (v1 adapter, Outbound, migration) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** v1 users keep working after shellmail.ai moves to v2. Their `sm_` tokens become Full tokens, the v1 endpoints answer in v1's published shapes (send included, with the same daily quotas), their addresses and recent mail are copied over by an idempotent script, and the switch is an owner-run cutover with a 7-day lossy rollback that never revives a token v2 stopped.

**Architecture:** The v1 paths (`/api/*`) are ordinary routes in the existing Policy table, all at `minProfile: full`, so the Phase 1 guard (deny by default, one `register()`, audit on every request) covers them unchanged. A Full token owns one persistent inbox (`inboxes.assigned_token`, `keep = 1`), and every v1 handler starts from that inbox (`mailboxOf`), so a token can never reach another token's mail. Sending goes through the existing mailer (Resend) after one conditional `INSERT` that reserves the token's quota, the owner's cap and the server's cap together. The migration is a pure function from v1 rows to v2 SQL statements with stable ids, run by a CLI over a local SQLite copy of v1's database; v1's own schema is never assumed: the owner writes the SELECTs (`v1-mapping.json`) after reading it.

**Tech Stack:** TypeScript, Cloudflare Workers, D1, R2, Email Routing, Hono, postal-mime, Vitest with `@cloudflare/vitest-pool-workers`, `@sentry/cloudflare` and Workers Analytics Engine (from Phase 1.5); Node 22 (`--experimental-strip-types`, `node:sqlite`, `node --test`) for the scripts.

**Spec:** `docs/superpowers/specs/2026-12-25-shellmail-v2-design.md` (sections 6, 9, 12, 13 and 13.5; phase 2 in section 14).

**Base:** branch `p15/2-ops` (Phase 1 with the signup gate p1/6-p1/8, and Phase 1.5 metrics, Sentry and canary). Every code block below was compiled and run against that base (16e597e): the finished phase passes 1887 Vitest tests, 10 `npm run test:scripts` tests, `tsc --noEmit`, and `wrangler deploy --dry-run` for production, staging and the canary.

**Migration number:** Phase 2 is `migrations/0012_phase2.sql`. 0009 is taken by the base; 0010 and 0011 are left for the no-signup Stage A (`docs/research/2026-12-26-no-signup-inbox-proposal.md`, section 5), which is built in parallel. If Stage A lands with other numbers, renumber before merging so the files apply in order; neither touches the other's tables.

**Ground rules for the implementer:**
- Clean rewrite: never open `~/shellmail` (v1's source) or v1's GitHub repository, and never read the code inside v1's npm packages. The v1 contract comes only from public documents: https://shellmail.ai/openapi.json (the reference for shapes and statuses), https://shellmail.ai/llms.txt, the shellmail.ai homepage, the npm READMEs of `shellmail`, `shellmail-mcp` and `@shellmail/sdk`, and the API table of the published ClawHub skill. `docs/v1-contract.md` (Task 16) records them. The published v1 clients may be **run** as black boxes against staging (Task 22), never read.
- Production data: an agent never touches v1 or v2 production. The only production reads in this plan are the **owner-run**, read-only, counts-only queries in `docs/migration.md`. The migration runs against staging first (Task 22). Cutover, DNS or routing changes, and every production write are **owner-run** manual steps (`docs/cutover-runbook.md`). No code step changes routing for shellmail.ai; the zone's Email Routing catch-all stays on v1 until the owner's cutover step. `test/deploy-config.test.ts` (Task 19) fails if a route appears in `wrangler.jsonc`.
- No accounts, deploys or secrets set by the implementer. Check builds with `npx wrangler deploy --dry-run`.
- Privacy: no personal data in logs, metrics, Sentry events, audit details or error text: ids, domains, counts and status codes only. Metrics use the closed vocabulary in `src/metrics.ts` (Task 1 extends it). Rate-limit keys are HMAC digests (`src/lib/ratekeys.ts`), never a raw IP or address. Migration reports are counts only. Error responses never include email content.
- Follow @workers-best-practices for Worker code.
- End every commit message with: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- Policy stays deny-by-default: a route exists only if `ROUTES` has a rule for it, and the matrix test (`test/policy-matrix.test.ts`) drives every rule with every kind of credential.

**Decisions this plan makes (from the spec, made explicit):**
- **Full tokens on v1 paths get v1's raw behavior.** No verified-sender withholding: every message is listed and its body returned, as v1 did, because these clients were built for that and the owner chose Full. Each item gains `sender_verified` and `flags` so a careful client can tell. Codes and links still come from v2's extraction, so text hidden from a human reader is never offered as `otp_code`.
- **Full tokens on v2 Sandbox endpoints get the Sandbox rules unchanged** (sender anchoring, no bodies). Mail copied from v1 is marked `sender_unverified` (v1 never recorded authentication), so no Sandbox view ever shows it.
- **Sandbox tokens get `403 not_in_profile` on every `/api/*` path.** `POST /api/addresses` (v1 signup) answers `410 gone` with the v2 setup command (spec section 9).
- **v1 shapes follow openapi.json**: send `201`, recover `200`, `/health` `{service, status, domain}`, `expires_at` on mail, `received_at` on sent items, thread `direction` `inbound`/`outbound`, webhook GET `{configured, url, has_secret}`, search and list limits up to 100, `body_text` required on send. Errors on `/api/*` are `{"error": "<message>", "code", "next_step"}`: `error` stays the human message v1 clients print.
- **New Full tokens are opt-in.** `FULL_TOKEN_POLICY` is `operator` (only owners with `owners.full_tokens_allowed = 1`; every migrated owner gets it) or `age:N`. Phase 1.5's token caps (20 an hour, 50 live) apply on the Full path too.
- **Send limits:** v1's plan tier gives `send_quota_daily` (free 10, shell 50, reef 100) in the last 24 hours, failed sends not counted, 5 a minute per token; on top, a per-owner cap (`SEND_OWNER_DAILY_CAP`, 200) and a server cap (`SEND_GLOBAL_DAILY_CAP`, 500, sized to the Resend plan minus `OWNER_MAIL_DAILY_CAP`), and a kill switch (`SEND_DISABLED=on`). New v2 Full tokens start at 10.
- **Bounces:** only hard bounces and complaints count; 3 in 7 days suspend sending for that token.
- **Names:** every v1 local part, live or held after deletion, goes into `v1_reserved_names` before cutover; no v2 owner can choose one (D10). The table stays after the window.
- **Recover cannot cut an agent off:** `POST /api/recover` issues a replacement token that takes over only at its first use; until then the old token keeps working.
- **The migration is idempotent and fails loudly.** Ids are derived from v1's (`stableId`); re-runs refresh what v1 changed (token hash, plan, webhook) unless v2 changed it (`v2_changed_at`), and v2-side deletions leave tombstones (`v1_deletions`). A collision with something v2 made itself (an address given to someone else) aborts the run instead of being skipped, and read-only pre-checks count such collisions first. A recovery email that v1 never verified never joins an existing v2 owner.
- **The rollback never revives a stopped token:** export-back disables in v1 every token v2 revoked, replaced, lowered or suspended, and lists those addresses for recovery.

**Out of scope for phase 2:** Reader profile, client packages 2.0 (`shellmail@2`, MCP and SDK, phase 4; this phase builds only their server side: `GET /v2/me`, `sm_` tokens on v2 routes), owner webhooks (`/v2/webhooks`), forwarders, custom domains, attachments on send, multiple recipients.

---

## File structure

```
migrations/0012_phase2.sql        Phase 2 schema: inbox origin and TTL, v1 plan, sent mail, webhooks, tombstones,
                                  v1 bodies, search text, reserved names, token replacement, Full opt-in
src/lib/crypto.ts                 (modify) sm_ secrets, stableId, HMAC, hex
src/lib/owner-email.ts            Which emails may own an account (moved out of owners.ts, shared with v1 and the migration)
src/lib/threads.ts                Thread ids; In-Reply-To and References for replies
src/lib/webhook-url.ts            Which webhook URLs are allowed
src/lib/errors.ts                 (modify) v1's error body for /api/* paths
src/outbound.ts                   Plan quotas, caps, kill switch, Full-token policy, send reservation
src/metrics.ts, src/sentry.ts     (modify) new closed metric events; new retention step names
src/policy.ts                     (modify) sm_ tokens, replacement activation, FULL routes, TOOLS registry
src/api/app.ts                    (modify) v1 error body, refused-token metric
src/api/me.ts                     GET /v2/me: profile, v1 address, quota, tools
src/api/owner-admin.ts            (modify) Full tokens with an address, PATCH /v2/tokens/:id, revoke cleanup
src/api/owners.ts                 (modify) owner-email rule, code purposes, exported mail budget
src/api/v1/mailbox.ts             The token's v1 mailbox, v1 summary shape, body loading
src/api/v1/mail.ts                GET/PATCH/DELETE /api/mail[/:id], search
src/api/v1/otp.ts                 GET /api/mail/otp (long poll)
src/api/v1/send.ts                POST /api/mail/send, GET /api/mail/sent
src/api/v1/threads.ts             GET /api/mail/threads[/:id]
src/api/v1/webhook.ts             PUT/GET/DELETE /api/webhook
src/api/v1/account.ts             /api/addresses (gone), /api/recover, DELETE /api/addresses/me, /api/auth/*
src/api/provider-events.ts        POST /internal/resend/events (Svix-signed bounces and complaints)
src/webhooks.ts                   v1 webhook payloads and delivery
src/mailer.ts                     (modify) from, html, headers, provider id
src/purge.ts                      (modify) purgeMessages, sent mail, v1 bodies, search text
src/retention.ts                  (modify) message TTL, sent mail, tombstones
src/inbound/{parse,handler}.ts    (modify) References, thread ids, search text, webhook after store
src/index.ts                      (modify) pass ctx to the email handler (inside the shared Sentry/plain handler)
canary/src/canary.ts              (modify) v1 mode: a Full sm_ token through GET /api/mail/otp
scripts/lib/sql.ts                Statements, literals, chunking
scripts/lib/v1-rows.ts            Canonical v1 row types, mapping file checks
scripts/lib/migrate.ts            buildImport: v1 rows -> v2 statements, pre-checks, reserved names, redaction
scripts/lib/export-back.ts        buildExportBack: v2 rows -> v1 statements (rollback), tokens to disable
scripts/migrate-v1.mjs            CLI over a local v1 SQLite copy (+ scripts/migrate-v1.test.mjs)
scripts/export-back.mjs           CLI over a local v2 SQLite copy (+ scripts/export-back.test.mjs)
scripts/v1-contract.mjs           The v1 contract over HTTP
scripts/v1-mapping.example.json   Template for the owner's v1-mapping.json (git-ignored)
test/v1-contract/contract.ts      The v1 contract cases (shared by Vitest and the HTTP runner)
docs/v1-contract.md               Sources, shapes, and where v1's docs are silent
docs/migration.md                 Owner-run schema read, planning counts, export, pre-check, import, checks
docs/cutover-runbook.md           Owner-run inventory, freeze, cutover, monitoring, rollback and cleanup checklists
docs/notices/2026-12-v2-cutover.md  User notice draft
```

Tests: `test/lib-phase2`, `me`, `full-tokens`, `v1-helpers`, `v1-mail`, `v1-search-otp`, `v1-send`, `v1-threads`, `provider-events`, `v1-webhook`, `v1-account`, `v1-retention`, `v1-policy`, `migrate`, `fixtures/v1-rows`, `v1-contract`, `export-back`, `deploy-config`, `canary/test/canary`, plus updates to `owner-admin`, `retention`, `metrics-retention`, `health`, `app` and `policy-matrix`; Node: `scripts/migrate-v1.test.mjs`, `scripts/export-back.test.mjs`.

**Owner-run steps** (never done by an agent) are marked **OWNER-RUN** and collected in `docs/migration.md` and `docs/cutover-runbook.md`:
- O1 schema read and planning counts (read-only, aggregates) before Task 14's mapping is filled in;
- O2 staging rehearsal (Task 22, needs Aaron's approval);
- O3 reserved names, freeze and cutover;
- O4 rollback, if needed.

---

### Task 1: Schema and shared pieces

**Files:**
- Create: `migrations/0012_phase2.sql`, `src/lib/owner-email.ts`, `src/outbound.ts`, `test/lib-phase2.test.ts`
- Modify: `src/lib/crypto.ts`, `src/api/owners.ts`, `src/env.ts`, `src/metrics.ts`, `src/sentry.ts`, `tsconfig.json`, `.gitignore`, `package.json`

- [ ] **Step 1: Write the failing tests**

```ts
// test/lib-phase2.test.ts
import { describe, expect, it } from "vitest";
import { hmacSha256, newSecret, sha256B32, stableId, toHex } from "../src/lib/crypto";
import { ownerEmailProblem } from "../src/lib/owner-email";
```
```ts

describe("crypto additions", () => {
  it("makes sm_ secrets, and stable ids that depend on prefix and input only", async () => {
    expect(newSecret("sm")).toMatch(/^sm_[a-z2-7]{32}$/);
    expect(await sha256B32("x")).toMatch(/^[a-z2-7]{16}$/);
    expect(await stableId("tok", "a@b")).toBe(await stableId("tok", "a@b"));
    expect(await stableId("tok", "a@b")).not.toBe(await stableId("ibx", "a@b"));
    expect(await stableId("ibx", "a@b")).toMatch(/^ibx_[a-z2-7]{16}$/);
  });

  it("computes HMAC-SHA256 (RFC 4231 test case 2)", async () => {
    const mac = await hmacSha256(new TextEncoder().encode("Jefe"), "what do ya want for nothing?");
    expect(toHex(mac)).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
  });
});

describe("ownerEmailProblem", () => {
  it("is the owner email rule, shared by signup, v1 recovery and the migration", () => {
    const env = { DOMAIN: "shellmail.test", RESERVED_EMAIL_DOMAINS: "shellmail.ai" };
    expect(ownerEmailProblem("o'brien@example.com", env)).toBeNull();
    expect(ownerEmailProblem("a@b", env)).toBe("invalid");
    expect(ownerEmailProblem("agent@shellmail.test", env)).toBe("reserved");
    expect(ownerEmailProblem("agent@x.shellmail.ai", env)).toBe("reserved");
    expect(ownerEmailProblem("someone@host.invalid", env)).toBe("reserved");
  });
});
```

Run: `npx vitest run test/lib-phase2.test.ts`
Expected: FAIL, `newSecret("sm")` not accepted by the type, `stableId` and `src/lib/owner-email` not found.

- [ ] **Step 2: Add the crypto helpers**

```diff
diff --git a/src/lib/crypto.ts b/src/lib/crypto.ts
--- a/src/lib/crypto.ts
+++ b/src/lib/crypto.ts
@@ -12,10 +12,31 @@ export function newId(prefix: string): string {
   return `${prefix}_${randomString(16)}`;
 }
 
-export function newSecret(prefix: "smo" | "sma"): string {
+// smo_: owner key. sma_: v2 agent token. sm_: v1-style agent token (reissued by POST /api/recover; v1 issued the rest).
+export function newSecret(prefix: "smo" | "sma" | "sm"): string {
   return `${prefix}_${randomString(32)}`;
 }
 
+// Base32 of SHA-256, cut to `length` characters.
+export async function sha256B32(input: string, length = 16): Promise<string> {
+  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
+  let out = "";
+  for (let i = 0; i < length; i++) out += B32[digest[i]! & 31];
+  return out;
+}
+
+// The same input always gives the same id, so a migration can be run again without making duplicates.
+export async function stableId(prefix: string, input: string): Promise<string> {
+  return `${prefix}_${await sha256B32(`${prefix}:${input}`)}`;
+}
+
+export async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
+  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
+  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(message)));
+}
+
+export const toHex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
+
 export function randomCode6(): string {
   const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
   return n.toString().padStart(6, "0");
```

- [ ] **Step 3: Move the owner-email rule to a shared module**

Signup (Phase 1's `normEmail`), v1 recovery (Task 11) and the migration (Task 14, in Node) must agree on which emails may own an account, so the rule moves out of `owners.ts` unchanged:

```ts
// src/lib/owner-email.ts
// Which emails may own an account. Shared by owner signup (src/api/owners.ts), v1 recovery
// (src/api/v1/account.ts) and the migration (scripts/lib/migrate.ts, run in Node: explicit extension).
import { hostMatches, isValidHost } from "./domains.ts";

// ASCII only: a mail system may fold Unicode look-alikes (fullwidth letters, long s, soft hyphen, zero-width
// space, the ideographic full stop) into another domain, ours included, after this check has passed.
// The local part is RFC 5322 atext and dots, apostrophes allowed (o'brien@), without '%' (old source routing).
// No comments, quotes, brackets or address literals anywhere.
const LOCAL_RE = /^[a-z0-9!#$&'*+\-./=?^_`{|}~]{1,64}$/;

// Special-use and private TLDs (RFC 2606, 6761, 6762, 7686; ICANN's .internal) and .arpa: no public mailbox.
export const RESERVED_TLDS = ["invalid", "test", "example", "localhost", "local", "onion", "internal", "arpa"];

export const specialUseHost = (host: string) => RESERVED_TLDS.includes(host.slice(host.lastIndexOf(".") + 1));

// Our own inboxes can receive the code mail, so an agent could sign itself up as a new owner with one.
export function reservedEmailDomain(domain: string, env: { DOMAIN: string; RESERVED_EMAIL_DOMAINS?: string }): boolean {
  if (specialUseHost(domain)) return true;
  const extra = (env.RESERVED_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
  return [env.DOMAIN, ...extra].some((d) => hostMatches(domain, d));
}

// "invalid": not an address we accept; "reserved": on a ShellMail or special-use domain; null: fine.
export function ownerEmailProblem(email: string, env: { DOMAIN: string; RESERVED_EMAIL_DOMAINS?: string }): "invalid" | "reserved" | null {
  const at = email.lastIndexOf("@");
  const domain = email.slice(at + 1);
  if (at < 1 || !LOCAL_RE.test(email.slice(0, at)) || !isValidHost(domain)) return "invalid";
  return reservedEmailDomain(domain, env) ? "reserved" : null;
}
```

`src/api/owners.ts` uses it, exports `takeMailBudget` (v1 recover spends the same `OWNER_MAIL_DAILY_CAP` budget, Task 11), limits owner codes to the `signup` and `recover` purposes (Task 11 stores a code of another purpose for the same email), and marks a migrated owner's email verified the first time they prove it:

```diff
diff --git a/src/api/owners.ts b/src/api/owners.ts
--- a/src/api/owners.ts
+++ b/src/api/owners.ts
@@ -8,38 +8,22 @@ import { getMailer, type Mailer } from "../mailer";
 import { track } from "../metrics";
 import { newId, newSecret, randomCode6, safeEqual, sha256Hex } from "../lib/crypto";
 import { ApiError } from "../lib/errors";
-import { hostMatches, isValidHost } from "../lib/domains";
+import { ownerEmailProblem } from "../lib/owner-email";
 import { readBody } from "../lib/http";
 import { DAY, HOUR, checkRate, rateFreesAt, takeRate } from "../lib/ratelimit";
 import { emailRateKey, ipBuckets, rateKeySecret } from "../lib/ratekeys";
 import { isoIn, nowIso } from "../lib/time";
 
-// ASCII only: a mail system may fold Unicode look-alikes (fullwidth letters, long s, soft hyphen, zero-width
-// space, the ideographic full stop) into another domain, ours included, after this check has passed.
-// The local part is RFC 5322 atext and dots, apostrophes allowed (o'brien@), without '%' (old source routing).
-// No comments, quotes, brackets or address literals anywhere.
-const LOCAL_RE = /^[a-z0-9!#$&'*+\-./=?^_`{|}~]{1,64}$/;
 const INTENDED_USES = ["codes", "reading", "sending"] as const;
 type Purpose = "signup" | "recover";
 
-// Special-use and private TLDs (RFC 2606, 6761, 6762, 7686; ICANN's .internal) and .arpa: no public mailbox.
-const RESERVED_TLDS = ["invalid", "test", "example", "localhost", "local", "onion", "internal", "arpa"];
-
-// Our own inboxes can receive the code mail, so an agent could sign itself up as a new owner with one.
-function reservedEmailDomain(domain: string, env: Env): boolean {
-  if (RESERVED_TLDS.includes(domain.slice(domain.lastIndexOf(".") + 1))) return true;
-  const extra = (env.RESERVED_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
-  return [env.DOMAIN, ...extra].some((d) => hostMatches(domain, d));
-}
-
 function normEmail(v: unknown, env: Env): string {
   const email = typeof v === "string" ? v.trim().toLowerCase() : "";
-  const at = email.lastIndexOf("@");
-  const domain = email.slice(at + 1);
-  if (at < 1 || !LOCAL_RE.test(email.slice(0, at)) || !isValidHost(domain)) {
+  const problem = ownerEmailProblem(email, env);
+  if (problem === "invalid") {
     throw new ApiError(400, "invalid_email", "That is not a valid email address.", "Send {\"email\": \"you@example.com\"}.");
   }
-  if (reservedEmailDomain(domain, env)) {
+  if (problem === "reserved") {
     throw new ApiError(400, "invalid_email", "Use your own email, not a ShellMail address.", "Sign up with an address a person reads, like you@yourcompany.com.");
   }
   return email;
@@ -86,7 +70,7 @@ async function mailerBusy(db: D1Database): Promise<ApiError> {
 }
 
 // Spent in one statement, so parallel requests cannot pass the cap.
-async function takeMailBudget(c: Context<AppEnv>): Promise<void> {
+export async function takeMailBudget(c: Context<AppEnv>): Promise<void> {
   if (!(await takeRate(c.env.DB, OWNER_MAIL_KEY, ownerMailCap(c.env), DAY))) throw await mailerBusy(c.env.DB);
 }
 
@@ -170,23 +154,25 @@ export async function verifyOwner(c: Context<AppEnv>) {
   // Spend an attempt before comparing, in one statement, so parallel guesses cannot pass the limit of 5.
   const now = nowIso();
   const live = await c.env.DB
-    .prepare("UPDATE owner_codes SET attempts = attempts + 1 WHERE email = ? AND expires_at > ? AND attempts < 5 RETURNING code_hash")
+    // Signup and recovery codes only: a code sent for anything else (such as a v1 plan check) is not an owner key.
+    .prepare("UPDATE owner_codes SET attempts = attempts + 1 WHERE email = ? AND purpose IN ('signup', 'recover') AND expires_at > ? AND attempts < 5 RETURNING code_hash")
     .bind(email, now)
     .all<{ code_hash: string }>();
   const hash = await sha256Hex(code);
   const hit = live.results.find((r) => safeEqual(r.code_hash, hash));
   if (!hit) throw invalid;
   // Only the request that deletes the row may use the code.
-  const claimed = await c.env.DB.prepare("DELETE FROM owner_codes WHERE email = ? AND code_hash = ?").bind(email, hit.code_hash).run();
+  const claimed = await c.env.DB.prepare("DELETE FROM owner_codes WHERE email = ? AND purpose IN ('signup', 'recover') AND code_hash = ?").bind(email, hit.code_hash).run();
   if (!claimed.meta.changes) throw invalid;
-  await c.env.DB.prepare("DELETE FROM owner_codes WHERE email = ?").bind(email).run();
+  await c.env.DB.prepare("DELETE FROM owner_codes WHERE email = ? AND purpose IN ('signup', 'recover')").bind(email).run();
 
   const ownerKey = newSecret("smo");
   const ownerKeyHash = await sha256Hex(ownerKey);
   const existing = await ownerIdFor(c.env.DB, email);
 
   if (existing) {
-    await c.env.DB.prepare("UPDATE owners SET owner_key_hash = ? WHERE id = ?").bind(ownerKeyHash, existing).run();
+    // A migrated v1 owner proves the email here for the first time.
+    await c.env.DB.prepare("UPDATE owners SET owner_key_hash = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(ownerKeyHash, now, existing).run();
     await audit(c.env.DB, { ownerId: existing, action: "owner.recover", result: "ok" });
     return c.json({ owner_key: ownerKey, message: "New owner key issued. The old one no longer works. Agent tokens are unchanged." });
   }
```

- [ ] **Step 4: Write the migration**

Before applying it to a database with data, run the index pre-check in `docs/migration.md` (step 5b).

```sql
-- Phase 2: Full tokens, the v1 adapter, minimal Outbound, and mail migrated from v1.
-- Numbered 0012: 0010 and 0011 are left for the no-signup Stage A work being built in parallel
-- (docs/research/2026-12-26-no-signup-inbox-proposal.md, section 5). D1 applies migrations in order, so either
-- may land first; neither touches the other's tables.
-- 'v1' for addresses migrated from ShellMail v1: the only ones POST /api/recover serves, and the only ones
-- the rollback export copies back.
ALTER TABLE inboxes ADD COLUMN origin TEXT NOT NULL DEFAULT 'v2';
-- Days a message is kept (v1 kept mail 7 days). NULL: for the inbox's lifetime.
ALTER TABLE inboxes ADD COLUMN message_ttl_days INTEGER;
-- A token has at most one persistent address: the one the v1 paths act on.
CREATE UNIQUE INDEX idx_inboxes_v1_address ON inboxes(assigned_token)
  WHERE keep = 1 AND assigned_token IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX idx_inboxes_ttl ON inboxes(message_ttl_days) WHERE message_ttl_days IS NOT NULL AND deleted_at IS NULL;
-- A migrated token's v1 plan ('free', 'shell' or 'reef'): shown by /api/auth/status, and the ceiling for its quota.
ALTER TABLE tokens ADD COLUMN v1_plan TEXT;
-- Set after repeated hard bounces or complaints; sending stays refused until an operator clears it.
ALTER TABLE tokens ADD COLUMN send_suspended_at TEXT;
CREATE INDEX idx_messages_thread ON messages(inbox_id, thread_id);
-- Kept so a reply sent from v2 can carry a correct References header (RFC 5322 section 3.6.4).
ALTER TABLE messages ADD COLUMN references_header TEXT;
-- Bodies of mail copied from v1. Mail v2 receives keeps its raw message in R2 instead.
CREATE TABLE v1_bodies (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  v1_id TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT
);
CREATE TABLE sent_messages (
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL REFERENCES tokens(id),
  owner_id TEXT NOT NULL REFERENCES owners(id),
  inbox_id TEXT NOT NULL REFERENCES inboxes(id),
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT,
  message_id_header TEXT NOT NULL,
  in_reply_to TEXT,
  reply_to_email TEXT,
  thread_id TEXT,
  provider_id TEXT,
  -- pending (quota reserved, provider not yet answered), sent, failed, bounced (permanent), bounced_soft, complained
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sent_token ON sent_messages(token_id, created_at);
CREATE INDEX idx_sent_inbox ON sent_messages(inbox_id, created_at);
CREATE INDEX idx_sent_provider ON sent_messages(provider_id);
-- For the per-owner and service-wide daily send caps.
CREATE INDEX idx_sent_owner ON sent_messages(owner_id, created_at);
CREATE INDEX idx_sent_created ON sent_messages(created_at);
CREATE TABLE webhooks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES owners(id),
  token_id TEXT REFERENCES tokens(id),
  url TEXT NOT NULL,
  -- Kept so deliveries can be signed.
  secret TEXT NOT NULL,
  format TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- Set when the URL or secret is changed through v2: the migration's delta run then leaves the row alone.
  v2_changed_at TEXT
);
CREATE UNIQUE INDEX idx_webhooks_v1_token ON webhooks(token_id) WHERE format = 'v1';
-- What users deleted from migrated data after cutover, so a rollback to v1 does not bring it back.
-- kind 'mail': ref is the v1 message id. kind 'address' and 'webhook': ref is the address.
CREATE TABLE v1_deletions (
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);
CREATE INDEX idx_v1_deletions_ts ON v1_deletions(deleted_at);
-- POST /api/recover: the reissued token takes over the address at its first use, and only then is this
-- (the old) token revoked, so a stranger who knows an address and its recovery email cannot cut a working
-- agent off.
ALTER TABLE tokens ADD COLUMN replaces_token_id TEXT;
-- Set when v2 changes a migrated token (owner PATCH or revoke, recovery, suspension): the delta run of the
-- migration then never overwrites it with v1's older state.
ALTER TABLE tokens ADD COLUMN v2_changed_at TEXT;
-- Operator opt-in for new Full tokens (FULL_TOKEN_POLICY, src/outbound.ts). Migrated owners get 1.
ALTER TABLE owners ADD COLUMN full_tokens_allowed INTEGER NOT NULL DEFAULT 0;
-- Every local part v1 ever handed out that was live or still held (v1 held deleted names 14 days). Loaded
-- by the owner before cutover (docs/cutover-runbook.md, A) and kept: no one may choose these names.
CREATE TABLE v1_reserved_names (
  local TEXT PRIMARY KEY,
  reason TEXT NOT NULL
);
-- Plain text of mail in persistent Full-token inboxes, capped, for v1's search (which matches bodies).
CREATE TABLE search_text (
  message_id TEXT PRIMARY KEY REFERENCES messages(id),
  body TEXT NOT NULL
);
```

- [ ] **Step 5: Add the Outbound module**

It has no Worker imports so the Node scripts can load it too. `reserveSend` is tested through `POST /api/mail/send` in Task 7, `fullTokenMinAgeDays` through `POST /v2/tokens` in Task 4.

```ts
// src/outbound.ts
// Minimal Outbound (spec section 6): sending for Full tokens only. A daily quota per token, a daily cap per
// owner and for the whole service, a per-minute burst limit, a kill switch, and suspension after repeated
// hard bounces or complaints.
// No imports: scripts/migrate-v1.mjs loads this file in Node too.
const HOUR = 3_600_000;

// v1's public plan limits (shellmail.ai/llms.txt): Free 10/day, Shell 50/day, Reef 100/day.
export const PLAN_QUOTAS: Record<string, number> = { free: 10, shell: 50, reef: 100 };
// For a new opt-in Full token, and the most an owner may set on one that has no v1 plan.
export const NEW_FULL_QUOTA = 10;
// v1's burst limit (llms.txt, "Anti-Spam").
export const SEND_BURST_PER_MINUTE = 5;
export const SUSPEND_AFTER = 3;
export const SUSPEND_WINDOW_MS = 7 * 24 * HOUR;
export const MAX_SEND_BYTES = 256 * 1024;
export const SENT_RETENTION_DAYS = 7;

// All of one owner's tokens together, and every token on the service, in any 24 hours. The service cap shares
// the mail provider's allowance with owner code mail (OWNER_MAIL_DAILY_CAP): set SEND_GLOBAL_DAILY_CAP to the
// provider plan's daily allowance minus that cap (docs/deploy.md).
export const DEFAULT_OWNER_SEND_DAILY_CAP = 200;
export const DEFAULT_GLOBAL_SEND_DAILY_CAP = 500;

type SendEnv = { SEND_DISABLED?: string; SEND_OWNER_DAILY_CAP?: string; SEND_GLOBAL_DAILY_CAP?: string; FULL_TOKEN_POLICY?: string };

const intVar = (raw: string | undefined, fallback: number) => {
  const n = raw?.trim() ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};

export const sendDisabled = (env: SendEnv) => env.SEND_DISABLED?.trim().toLowerCase() === "on";
export const ownerSendCap = (env: SendEnv) => intVar(env.SEND_OWNER_DAILY_CAP, DEFAULT_OWNER_SEND_DAILY_CAP);
export const globalSendCap = (env: SendEnv) => intVar(env.SEND_GLOBAL_DAILY_CAP, DEFAULT_GLOBAL_SEND_DAILY_CAP);

// Who may create a new Full token (sending is abuse-prone, so never anyone by default):
//   "operator" (default): only owners an operator has marked (owners.full_tokens_allowed = 1; migrated owners are);
//   "age:N": those, and owners whose account is at least N days old.
export function fullTokenMinAgeDays(env: SendEnv): number | null {
  const m = /^age:(\d{1,4})$/.exec(env.FULL_TOKEN_POLICY?.trim() ?? "");
  return m ? Number(m[1]) : null;
}

// The highest quota an owner may give a token: its v1 plan's, or the new-token default.
export const quotaCap = (v1Plan: string | null) => PLAN_QUOTAS[v1Plan ?? ""] ?? NEW_FULL_QUOTA;

export type SendLimit = "quota" | "owner_cap" | "global_cap";

// Inserts a pending sent_messages row only if the token, its owner and the service are all under their
// limits for the last 24 hours (failures not counted). One statement, so parallel sends cannot all slip
// under. On refusal, says which limit was hit.
export async function reserveSend(
  db: D1Database,
  row: { id: string; tokenId: string; ownerId: string; inboxId: string; to: string; subject: string; text: string | null; html: string | null; messageId: string; inReplyTo: string | null; replyToEmail: string | null; threadId: string; now: string },
  limits: { quota: number; ownerCap: number; globalCap: number },
): Promise<SendLimit | null> {
  const dayAgo = new Date(Date.parse(row.now) - 24 * HOUR).toISOString();
  const counted = "created_at > ?14 AND status != 'failed'";
  const res = await db
    .prepare(
      "INSERT INTO sent_messages (id, token_id, owner_id, inbox_id, to_address, subject, body_text, body_html, message_id_header, in_reply_to, reply_to_email, thread_id, status, created_at) " +
        "SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'pending', ?13 " +
        `WHERE (SELECT COUNT(*) FROM sent_messages WHERE token_id = ?2 AND ${counted}) < ?15 ` +
        `AND (SELECT COUNT(*) FROM sent_messages WHERE owner_id = ?3 AND ${counted}) < ?16 ` +
        `AND (SELECT COUNT(*) FROM sent_messages WHERE ${counted}) < ?17`,
    )
    .bind(row.id, row.tokenId, row.ownerId, row.inboxId, row.to, row.subject, row.text, row.html, row.messageId, row.inReplyTo, row.replyToEmail, row.threadId, row.now, dayAgo, limits.quota, limits.ownerCap, limits.globalCap)
    .run();
  if (res.meta.changes === 1) return null;
  // Which one: read after the refusal, for the error message only.
  const n = await db
    .prepare(`SELECT (SELECT COUNT(*) FROM sent_messages WHERE token_id = ?1 AND ${counted.replace("?14", "?3")}) AS t, (SELECT COUNT(*) FROM sent_messages WHERE owner_id = ?2 AND ${counted.replace("?14", "?3")}) AS o`)
    .bind(row.tokenId, row.ownerId, dayAgo)
    .first<{ t: number; o: number }>();
  return n!.t >= limits.quota ? "quota" : n!.o >= limits.ownerCap ? "owner_cap" : "global_cap";
}

export async function sentToday(db: D1Database, tokenId: string): Promise<number> {
  const dayAgo = new Date(Date.now() - 24 * HOUR).toISOString();
  const row = await db.prepare("SELECT COUNT(*) AS n FROM sent_messages WHERE token_id = ? AND created_at > ? AND status != 'failed'").bind(tokenId, dayAgo).first<{ n: number }>();
  return row!.n;
}
```

- [ ] **Step 6: Env, metrics vocabulary and Sentry step names**

```diff
diff --git a/src/env.ts b/src/env.ts
--- a/src/env.ts
+++ b/src/env.ts
@@ -13,6 +13,16 @@ export interface Env {
   RATE_KEY_SECRET?: string;
   MAILER_MODE: "resend" | "memory";
   RESEND_API_KEY?: string;
+  // Signing secret (whsec_...) of the Resend webhook that reports bounces and complaints. Unset: the
+  // endpoint answers 404 and no token is ever suspended automatically.
+  RESEND_WEBHOOK_SECRET?: string;
+  // Outbound (src/outbound.ts). "on" refuses every send (kill switch).
+  SEND_DISABLED?: string;
+  // Most sends in any 24 hours by all of one owner's tokens (default 200), and by the whole service (default 500).
+  SEND_OWNER_DAILY_CAP?: string;
+  SEND_GLOBAL_DAILY_CAP?: string;
+  // Who may create new Full tokens: "operator" (default; owners.full_tokens_allowed) or "age:N" (also owners N+ days old).
+  FULL_TOKEN_POLICY?: string;
   // Most inboxes one retention run purges (1-200, default 200).
   RETENTION_MAX_INBOXES?: string;
   // Workers Analytics Engine dataset for product counters (src/metrics.ts). Optional.
```

The metrics vocabulary is closed: every label is a literal in this file, so nothing personal can be recorded. The new events are counted in Tasks 5 (`token_auth_failed`), 7 (`v1_send`), 9 (`provider_event`), 10 (`v1_webhook`) and 11 (`v1_recover`):

```diff
diff --git a/src/metrics.ts b/src/metrics.ts
--- a/src/metrics.ts
+++ b/src/metrics.ts
@@ -45,6 +45,12 @@ export const EVENTS = {
     reader_tokens: COUNT_BUCKETS,
     full_tokens: COUNT_BUCKETS,
   },
+  // Phase 2 (v1 adapter, Outbound). Labels are closed lists, like the rest.
+  token_auth_failed: { prefix: ["sm", "sma", "smo", "other"] },
+  v1_send: { result: ["sent", "failed", "quota", "owner_cap", "global_cap", "burst", "suspended", "disabled"], reply: BOOL },
+  provider_event: { type: ["bounced", "bounced_soft", "complained", "ignored"], suspended: BOOL },
+  v1_webhook: { kind: ["json", "slack", "discord"], result: ["delivered", "http_error", "redirect", "network_error"] },
+  v1_recover: { result: ["reissued", "no_match", "reserved_email"] },
 } as const;
 
 // A count: a non-negative integer, at most MAX_COUNT.
```

Task 12 adds three retention steps; Sentry accepts only listed step names as tags:

```diff
diff --git a/src/sentry.ts b/src/sentry.ts
--- a/src/sentry.ts
+++ b/src/sentry.ts
@@ -72,7 +72,7 @@ const exception = (e: Exception): Exception => ({
 });
 
 // The retention steps (src/retention.ts), the only tag value an event may carry.
-export const RETENTION_STEPS = ["owner_codes", "rate_events", "audit", "inboxes"] as const;
+export const RETENTION_STEPS = ["owner_codes", "rate_events", "audit", "messages", "sent", "v1_deletions", "inboxes"] as const;
 export type RetentionStep = (typeof RETENTION_STEPS)[number];
 const stepTag = (tags: Event["tags"]) => {
   const step = tags?.step;
```

- [ ] **Step 7: Let scripts share Worker modules, test them, and keep migration files out of git**

```diff
diff --git a/tsconfig.json b/tsconfig.json
--- a/tsconfig.json
+++ b/tsconfig.json
@@ -7,7 +7,8 @@
     "types": ["@cloudflare/workers-types", "@cloudflare/vitest-plugin/types"],
     "strict": true,
     "noEmit": true,
-    "skipLibCheck": true
+    "skipLibCheck": true,
+    "allowImportingTsExtensions": true
   },
-  "include": ["src", "test", "canary"]
+  "include": ["src", "test", "canary", "scripts"]
 }
```

```diff
diff --git a/.gitignore b/.gitignore
--- a/.gitignore
+++ b/.gitignore
@@ -6,3 +6,11 @@ node_modules/
 __pycache__/
 *.pyc
 .claude/
+
+# Migration work files: hold tokens, hashes and mail. Never commit.
+v1-mapping.json
+*.sqlite
+v1-copy*.sql
+v2-import*.sql
+export-back*.sql
+migration-work/
```

```diff
diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -5,7 +5,7 @@
   "scripts": {
     "test": "vitest run",
     "typecheck": "tsc --noEmit",
-    "test:scripts": "node --test scripts/*.test.mjs",
+    "test:scripts": "node --experimental-strip-types --no-warnings --test scripts/*.test.mjs",
     "dev": "wrangler dev",
     "deploy": "wrangler deploy"
   },
```

Modules that the Node scripts load (`src/lib/threads.ts`, `src/lib/webhook-url.ts`, `src/lib/owner-email.ts`, `src/lib/domains.ts`, `src/lib/crypto.ts`, `src/outbound.ts`, `src/inbound/parse.ts`) must use explicit `.ts` relative imports (or none), and no enums or parameter properties: Node only strips types.

- [ ] **Step 8: Run the tests and the type check**

Run: `npx vitest run test/lib-phase2.test.ts test/owners.test.ts test/owners-security.test.ts test/metrics.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add migrations/0012_phase2.sql src/lib/crypto.ts src/lib/owner-email.ts src/outbound.ts src/api/owners.ts src/env.ts src/metrics.ts src/sentry.ts tsconfig.json .gitignore package.json test/lib-phase2.test.ts
git commit -m "feat: phase 2 schema, stable ids, outbound limits, metric events

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Thread ids and reply headers

v1 exposes `thread_id` and thread endpoints. A thread is keyed by its root message: the first id in `References`, else `In-Reply-To`, else the message's own `Message-ID`. Sent replies (Task 7) use the same function, so they join the thread. A reply's `In-Reply-To` and `References` are built from the parent's headers (RFC 5322 section 3.6.4), and only well-formed ids (`^<[^<>\s]{1,250}>$`) are ever copied into a header.

**Files:**
- Create: `src/lib/threads.ts`
- Modify: `src/inbound/parse.ts`, `src/inbound/handler.ts`, `test/lib-phase2.test.ts`

- [ ] **Step 1: Write the failing tests**

Add `import { replyHeaders, threadIdOf } from "../src/lib/threads";` to the imports of `test/lib-phase2.test.ts`, and append:

```ts
describe("threadIdOf", () => {
  it("uses the root of References, then In-Reply-To, then the Message-ID", async () => {
    const root = await threadIdOf({ messageId: "<A@x>" }, "em_1");
    expect(root).toMatch(/^th_[a-z2-7]{16}$/);
    expect(await threadIdOf({ messageId: "<b@x>", inReplyTo: "<a@x>" }, "em_2")).toBe(root);
    expect(await threadIdOf({ messageId: "<c@x>", inReplyTo: "<b@x>", references: "<a@x> <b@x>" }, "em_3")).toBe(root);
    expect(await threadIdOf({}, "em_4")).not.toBe(await threadIdOf({}, "em_5"));
  });
});

describe("replyHeaders", () => {
  it("replies to a valid Message-ID and extends its References chain", () => {
    expect(replyHeaders({ messageId: "<p3@x>", inReplyTo: "<p2@x>", references: "<p1@x> <p2@x>" })).toEqual({ inReplyTo: "<p3@x>", references: "<p1@x> <p2@x> <p3@x>" });
    // No References: the parent's In-Reply-To stands in for it.
    expect(replyHeaders({ messageId: "<p2@x>", inReplyTo: "<p1@x>", references: null })).toEqual({ inReplyTo: "<p2@x>", references: "<p1@x> <p2@x>" });
    expect(replyHeaders({ messageId: "<p1@x>", inReplyTo: null, references: null })).toEqual({ inReplyTo: "<p1@x>", references: "<p1@x>" });
  });

  it("never copies a malformed id into a header, and keeps References short", () => {
    // No valid parent id: nothing to thread on, so neither header is set.
    expect(replyHeaders({ messageId: "<bad id>\r\nBcc: x@y.z", inReplyTo: null, references: "junk <ok@x>" })).toEqual({ inReplyTo: null, references: null });
    expect(replyHeaders({ messageId: "<p2@x>", inReplyTo: null, references: "junk <a b> <ok@x>" })).toEqual({ inReplyTo: "<p2@x>", references: "<ok@x> <p2@x>" });
    expect(replyHeaders({ messageId: null, inReplyTo: null, references: null })).toEqual({ inReplyTo: null, references: null });
    const long = Array.from({ length: 40 }, (_, i) => `<id-${i}-${"x".repeat(30)}@example.com>`).join(" ");
    const r = replyHeaders({ messageId: "<last@x>", inReplyTo: null, references: long })!;
    expect(r.references!.length).toBeLessThanOrEqual(900);
    expect(r.references!.startsWith("<id-0-")).toBe(true); // the root stays
    expect(r.references!.endsWith("<last@x>")).toBe(true);
  });
});
```

Run: `npx vitest run test/lib-phase2.test.ts`
Expected: FAIL, `src/lib/threads` not found.

- [ ] **Step 2: Implement**

```ts
// src/lib/threads.ts
// Explicit extension: Node also loads this file, for scripts/migrate-v1.mjs.
import { sha256B32 } from "./crypto.ts";

// The first <message-id> in a header value, lower-cased; or the trimmed value when it has none.
function firstId(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const m = /<([^<>\s]+)>/.exec(value);
  return (m ? m[1]! : value.trim()).toLowerCase();
}

// A conversation's id: a hash of its first message's Message-ID, taken from References, else In-Reply-To,
// else the message's own Message-ID. `fallback` (our own message id) is used when there is none.
// Hashed, so it is safe in a URL and says nothing of the headers.
export async function threadIdOf(h: { references?: string | null; inReplyTo?: string | null; messageId?: string | null }, fallback: string): Promise<string> {
  const root = firstId(h.references) ?? firstId(h.inReplyTo) ?? firstId(h.messageId);
  return `th_${await sha256B32(root ?? `own:${fallback}`)}`;
}

export const THREAD_ID = /^th_[a-z2-7]{16}$/;

// A well-formed message id as it appears in a header: angle brackets, no spaces, not absurdly long.
export const MESSAGE_ID = /^<[^<>\s]{1,250}>$/;
const IDS = /<[^<>\s]{1,250}>/g;

// The valid message ids in a header value, in order.
export const messageIds = (value: string | null | undefined): string[] => (value ? value.match(IDS) ?? [] : []);

// In-Reply-To and References for a reply to `original` (RFC 5322 section 3.6.4): the parent's References
// (else its In-Reply-To) followed by its Message-ID. Ids that are not well formed are dropped; the root and
// the latest ids are kept when the list is long, so the header stays under 998 characters.
export function replyHeaders(original: { messageId: string | null; inReplyTo: string | null; references: string | null }): { inReplyTo: string | null; references: string | null } {
  const parent = original.messageId && MESSAGE_ID.test(original.messageId.trim()) ? original.messageId.trim() : null;
  if (!parent) return { inReplyTo: null, references: null };
  const chain = messageIds(original.references);
  const ids = [...(chain.length ? chain : messageIds(original.inReplyTo)), parent];
  const unique = ids.filter((id, i) => ids.indexOf(id) === i);
  const kept = [...unique];
  while (kept.length > 2 && kept.join(" ").length > 900) kept.splice(1, 1);
  return { inReplyTo: parent, references: kept.join(" ") };
}
```

```diff
diff --git a/src/inbound/parse.ts b/src/inbound/parse.ts
--- a/src/inbound/parse.ts
+++ b/src/inbound/parse.ts
@@ -7,6 +7,7 @@ export interface ParsedEmail {
   subject: string;
   messageId: string | null;
   inReplyTo: string | null;
+  references: string | null;
   html: string | null;
   text: string | null;
   headers: { key: string; value: string }[];
@@ -56,6 +57,7 @@ export async function parseEmail(raw: ArrayBuffer): Promise<ParsedEmail> {
     subject: e.subject ?? "",
     messageId: e.messageId ?? null,
     inReplyTo: e.inReplyTo ?? null,
+    references: e.references ?? null,
     html: e.html ?? null,
     text: e.text ?? null,
     headers,
```

In `src/inbound/handler.ts` (Task 6 adds search text and Task 10 the webhook to the same functions):

```diff
@@ imports
+import { threadIdOf } from "../lib/threads";
@@ interface Summary
   inReplyTo: string | null;
+  references: string | null;
@@ const unparsed = (): Summary => ({
   inReplyTo: null,
+  references: null,
@@ async function summarize(
     inReplyTo: truncate(parsed.inReplyTo, MAX_HEADER_CHARS),
+    references: truncate(parsed.references, MAX_HEADER_CHARS),
@@ async function store(
 ): Promise<void> {
+  const threadId = await threadIdOf(s, m.id);
   const stmts = [
     db
       .prepare(
-        "INSERT INTO messages (id, inbox_id, received_at, from_address, from_name, subject, message_id_header, in_reply_to, thread_id, " +
-          "sender_domain, sender_site, sender_verified, auth_json, size_bytes, r2_key, flags_json, body_retained) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
+        "INSERT INTO messages (id, inbox_id, received_at, from_address, from_name, subject, message_id_header, in_reply_to, references_header, thread_id, " +
+          "sender_domain, sender_site, sender_verified, auth_json, size_bytes, r2_key, flags_json, body_retained) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
       )
       .bind(
-        m.id, m.inboxId, m.receivedAt, s.fromAddress, s.fromName, s.subject, s.messageId, s.inReplyTo, s.inReplyTo ?? s.messageId,
+        m.id, m.inboxId, m.receivedAt, s.fromAddress, s.fromName, s.subject, s.messageId, s.inReplyTo, s.references, threadId,
```

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/lib-phase2.test.ts test/inbound.test.ts test/emails.test.ts test/metrics-inbound.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/lib/threads.ts src/inbound/parse.ts src/inbound/handler.ts test/lib-phase2.test.ts
git commit -m "feat: thread ids and validated reply headers

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: sm_ tokens and GET /v2/me

v1 tokens keep working as v2 agent tokens. `GET /v2/me` is the server side of spec section 13.5: v2 clients ask it what a token may do instead of guessing from the prefix.

**Files:**
- Create: `src/api/me.ts`, `test/v1-helpers.ts`, `test/me.test.ts`
- Modify: `src/policy.ts`, `src/api/router.ts`, `test/policy-matrix.test.ts`

- [ ] **Step 1: Write the test helper**

`migratedAccount` writes what the migration (Task 14) writes for one v1 address, so endpoint tests do not depend on the script. `v1()` takes optional env overrides (caps, kill switch) for a single call.

```ts
// test/v1-helpers.ts
import { env } from "cloudflare:workers";
import { newSecret, sha256Hex, stableId } from "../src/lib/crypto";
import { PLAN_QUOTAS } from "../src/outbound";
import { call, deliver, pass } from "./helpers";

export interface V1Account {
  token: string;
  tokenId: string;
  ownerId: string;
  inboxId: string;
  address: string;
}

// What the migration (scripts/lib/migrate.ts) writes for one v1 address: an owner keyed by the recovery
// email, a Full sm_ token with its plan's quota, and a persistent inbox assigned to it.
export async function migratedAccount(o: { email?: string; local?: string; plan?: "free" | "shell" | "reef" } = {}): Promise<V1Account> {
  const email = o.email ?? "owner@example.com";
  const address = `${o.local ?? "my-agent"}@shellmail.test`;
  const plan = o.plan ?? "free";
  const token = newSecret("sm");
  // An owner with this email may already exist (signed up to v2 first): the migration joins it.
  await env.DB.prepare("INSERT OR IGNORE INTO owners (id, email, owner_key_hash, created_at) VALUES (?, ?, ?, ?)")
    .bind(await stableId("own", email), email, `unset:${await stableId("own", email)}`, new Date().toISOString()).run();
  const ownerId = (await env.DB.prepare("SELECT id FROM owners WHERE email = ?").bind(email).first<{ id: string }>())!.id;
  const tokenId = await stableId("tok", address);
  const inboxId = await stableId("ibx", address);
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB
      .prepare("INSERT INTO tokens (id, owner_id, token_hash, hash_scheme, profile, send_quota_daily, v1_plan, label, created_at) VALUES (?, ?, ?, 'sha256', 'full', ?, ?, ?, ?)")
      .bind(tokenId, ownerId, await sha256Hex(token), PLAN_QUOTAS[plan], plan, address, now),
    env.DB
      .prepare("INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, expires_at, created_at, origin, message_ttl_days) VALUES (?, ?, ?, ?, 1, NULL, ?, 'v1', 7)")
      .bind(inboxId, ownerId, tokenId, address, now),
  ]);
  return { token, tokenId, ownerId, inboxId, address };
}

export const v1 = (method: string, path: string, token: string, body?: unknown, extraEnv?: object) =>
  call(method, path, { token, body, ...(extraEnv && { env: extraEnv as never }) });

// A message from `domain`, authenticated as that domain unless `verified` is false.
export function mailTo(address: string, o: { from?: string; subject?: string; text?: string; html?: string; verified?: boolean } = {}) {
  const from = o.from ?? "no-reply@github.com";
  const domain = from.slice(from.indexOf("@") + 1);
  return deliver({
    from,
    fromName: "Sender",
    to: address,
    subject: o.subject ?? "Your verification code",
    ...(o.html !== undefined ? { html: o.html } : { text: o.text ?? "Your verification code is 482913" }),
    auth: o.verified === false ? `mx.test; dkim=fail header.d=${domain}` : pass(domain),
  });
}

export async function onlyEmailId(): Promise<string> {
  return (await env.DB.prepare("SELECT id FROM messages ORDER BY rowid DESC LIMIT 1").first<{ id: string }>())!.id;
}
```

- [ ] **Step 2: Write the failing tests**

```ts
// test/me.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { TOOLS, ROUTES, atLeast } from "../src/policy";
import { call, deliver, pass, signup } from "./helpers";
import { migratedAccount } from "./v1-helpers";

describe("sm_ tokens", () => {
  it("authenticate as the Full token the migration stored, and stop when revoked", async () => {
    const a = await migratedAccount();
    expect((await call("GET", "/v2/me", { token: a.token })).json).toMatchObject({ token_id: a.tokenId, profile: "full" });
    await env.DB.prepare("UPDATE tokens SET revoked_at = '2026-12-01T00:00:00.000Z'").run();
    expect((await call("GET", "/v2/me", { token: a.token })).status).toBe(401);
  });

  it("are refused with another prefix or an unknown hash scheme", async () => {
    const a = await migratedAccount();
    expect((await call("GET", "/v2/me", { token: a.token.replace(/^sm_/, "sma_") })).status).toBe(401);
    await env.DB.prepare("UPDATE tokens SET hash_scheme = 'v1_unknown'").run();
    expect((await call("GET", "/v2/me", { token: a.token })).status).toBe(401);
  });
});

describe("GET /v2/me", () => {
  it("lists only the tools the token may use", async () => {
    const { agent_token } = await signup();
    const sandbox = (await call("GET", "/v2/me", { token: agent_token })).json;
    expect(sandbox).toMatchObject({ profile: "sandbox", v1_address: null, send_quota_daily: null });
    expect(sandbox.tools.sort()).toEqual(["create_inbox", "delete_inbox", "list_emails", "wait_for_code", "wait_for_email"]);
    const a = await migratedAccount({ email: "v1@example.com" });
    const full = (await call("GET", "/v2/me", { token: a.token })).json;
    expect(full).toMatchObject({ profile: "full", v1_address: a.address, send_quota_daily: 10 });
    expect(full.tools).toContain("wait_for_code");
  });

  it("names only routes that exist, at a profile that allows them", () => {
    for (const [name, tool] of Object.entries(TOOLS)) {
      for (const route of tool.routes) {
        const rule = ROUTES[route];
        expect(rule, `${name}: ${route}`).toMatchObject({ auth: "agent" });
        expect(atLeast(tool.profile, (rule as { minProfile: "sandbox" | "full" }).minProfile), name).toBe(true);
      }
    }
  });
});

describe("Full tokens on v2 Sandbox endpoints", () => {
  it("get the Sandbox view, sender checks included, of inboxes they create", async () => {
    const a = await migratedAccount();
    const inbox = (await call("POST", "/v2/inboxes", { token: a.token, body: { for: "github.com" } })).json;
    await deliver({ from: "x@githab.com", to: inbox.address, subject: "Code", text: "Your code is 987654", auth: pass("githab.com") });
    const r = await call("GET", `/v2/inboxes/${inbox.inbox_id}/code?wait=0`, { token: a.token });
    expect(r.json.error).toBe("ignored_other_domain");
    expect(r.text).not.toContain("987654");
  });
});
```

Run: `npx vitest run test/me.test.ts`
Expected: FAIL, `TOOLS` and `atLeast` not exported, `/v2/me` not found.

- [ ] **Step 3: Implement the policy changes**

In `src/policy.ts`, after `RANK`:

```ts
export const atLeast = (profile: Profile, min: Profile) => RANK[profile] >= RANK[min];
```

Add to `ROUTES`, after `"GET /v2/emails/:id/raw"`:

```ts
  "GET /v2/me": { auth: "agent", minProfile: "sandbox" },
```

After `ROUTES`, add the tools registry. This task adds the five Sandbox tools; Task 13 adds the ten v1 tools once their routes exist.

```ts
// The tools a client may offer for each profile, with the routes each one calls. GET /v2/me returns them, so
// clients (MCP tools/list, CLI help) never offer a tool the server would refuse. v1 tools need a v1 address.
export const TOOLS: Record<string, { profile: Profile; v1?: true; routes: string[] }> = {
  create_inbox: { profile: "sandbox", routes: ["POST /v2/inboxes"] },
  wait_for_code: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/code"] },
  wait_for_email: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/emails"] },
  list_emails: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/emails", "GET /v2/inboxes"] },
  delete_inbox: { profile: "sandbox", routes: ["DELETE /v2/inboxes/:id"] },
};

export function toolsFor(profile: Profile, hasV1Address: boolean): string[] {
  return Object.entries(TOOLS)
    .filter(([, t]) => atLeast(profile, t.profile) && (!t.v1 || hasV1Address))
    .map(([name]) => name);
}
```

Replace `authenticate` and add the hash schemes and the replacement step before it. `replaces_token_id` (migration 0012) is set only by v1 recover (Task 11), which tests the activation; until then no row has it:

```ts
// How agent tokens are stored. Migrated v1 tokens (sm_) are stored as SHA-256 hex like v2's (sma_), whatever
// form v1 kept them in (the migration converts). A scheme is added here only if v1's storage cannot be
// converted; see docs/migration.md, "Token storage".
export const HASH_SCHEMES: Record<string, (secret: string) => Promise<string>> = { sha256: sha256Hex };
const SCHEMES_FOR = { sma_: ["sha256"], sm_: Object.keys(HASH_SCHEMES) } as const;

async function findToken(db: D1Database, secret: string, schemes: readonly string[]) {
  for (const scheme of schemes) {
    const row = await db
      .prepare("SELECT id, owner_id, profile, replaces_token_id FROM tokens WHERE token_hash = ? AND hash_scheme = ? AND revoked_at IS NULL")
      .bind(await HASH_SCHEMES[scheme]!(secret), scheme)
      .first<{ id: string; owner_id: string; profile: Profile; replaces_token_id: string | null }>();
    if (row) return row;
  }
  return null;
}
```

```ts
async function findToken(db: D1Database, secret: string, schemes: readonly string[]) {
  for (const scheme of schemes) {
    const row = await db
      .prepare("SELECT id, owner_id, profile, replaces_token_id FROM tokens WHERE token_hash = ? AND hash_scheme = ? AND revoked_at IS NULL")
      .bind(await HASH_SCHEMES[scheme]!(secret), scheme)
      .first<{ id: string; owner_id: string; profile: Profile; replaces_token_id: string | null }>();
    if (row) return row;
  }
  return null;
}
```

```ts
// The first use of a token POST /api/recover issued: it takes over the old token's address and webhook, and
// the old token (and any other replacement for it) stops working. One batch, so the address is never left
// without a token; running it twice (two first requests at once) changes nothing more.
async function activateReplacement(db: D1Database, tokenId: string, oldId: string): Promise<void> {
  const now = nowIso();
  await db.batch([
    db.prepare("UPDATE tokens SET replaces_token_id = NULL WHERE id = ? AND replaces_token_id = ?").bind(tokenId, oldId),
    db.prepare("UPDATE inboxes SET assigned_token = ?1 WHERE assigned_token = ?2 AND keep = 1").bind(tokenId, oldId),
    db.prepare("UPDATE webhooks SET token_id = ?1, v2_changed_at = ?3 WHERE token_id = ?2").bind(tokenId, oldId, now),
    db.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE (id = ?2 OR (replaces_token_id = ?2 AND id != ?3)) AND revoked_at IS NULL").bind(now, oldId, tokenId),
  ]);
}
```

```ts
export async function authenticate(db: D1Database, header: string | undefined): Promise<Principal> {
  if (!header) return { kind: "anonymous" };
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return { kind: "invalid" };
  const secret = m[1]!;
  if (secret.startsWith("smo_")) {
    const hash = await sha256Hex(secret);
    const row = await db.prepare("SELECT id FROM owners WHERE owner_key_hash = ?").bind(hash).first<{ id: string }>();
    return row ? { kind: "owner", ownerId: row.id } : { kind: "invalid" };
  }
  const prefix = secret.startsWith("sma_") ? "sma_" : secret.startsWith("sm_") ? "sm_" : null;
  if (!prefix) return { kind: "invalid" };
  const row = await findToken(db, secret, SCHEMES_FOR[prefix]);
  if (!row) return { kind: "invalid" };
  if (row.replaces_token_id) await activateReplacement(db, row.id, row.replaces_token_id);
  await db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
  return { kind: "agent", ownerId: row.owner_id, tokenId: row.id, profile: row.profile };
}
```

- [ ] **Step 4: Implement GET /v2/me**

```ts
// src/api/me.ts
// GET /v2/me: what this agent token is, and the tools a client should offer for it. Clients (MCP tools/list,
// CLI help) use this instead of guessing from the token's prefix.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { agentOf } from "./inboxes";
import { nowIso } from "../lib/time";
import { toolsFor, type Profile } from "../policy";

export async function me(c: Context<AppEnv>) {
  const p = agentOf(c);
  const [token, box] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT profile, reader_mode, send_quota_daily, label FROM tokens WHERE id = ?").bind(p.tokenId),
    c.env.DB
      .prepare("SELECT address FROM inboxes WHERE assigned_token = ? AND keep = 1 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
      .bind(p.tokenId, nowIso()),
  ]);
  const t = token!.results[0] as { profile: Profile; reader_mode: string; send_quota_daily: number | null; label: string | null };
  const address = (box!.results[0] as { address: string } | undefined)?.address ?? null;
  return c.json({
    token_id: p.tokenId,
    label: t.label,
    profile: t.profile,
    reader_mode: t.reader_mode,
    // The address the v1 paths act on (Full tokens only).
    v1_address: t.profile === "full" ? address : null,
    send_quota_daily: t.profile === "full" ? t.send_quota_daily : null,
    tools: toolsFor(t.profile, t.profile === "full" && address !== null),
  });
}
```

In `src/api/router.ts`: `import { me } from "./me";` and, after `register(app, "GET /v2/audit", listAudit);`:

```ts
register(app, "GET /v2/me", me);
```

- [ ] **Step 5: Add the route to the policy matrix**

In `test/policy-matrix.test.ts`, add to `MATRIX` after `"GET /v2/emails/:id/raw"`:

```ts
  "GET /v2/me": agentRoute(OK, OK),
```

and in the sibling-token check, allow the sibling's own token id (which `GET /v2/me` names and which is in `aIds`):

```diff
     if (who === "sibling agent token" && ROUTES[route]!.auth === "agent") {
-      for (const id of aIds) expect(r.text).not.toContain(id);
+      // GET /v2/me names the sibling's own token id, which is in aIds.
+      for (const id of aIds) if (!(route === "GET /v2/me" && id === ids["/v2/tokens/:id"])) expect(r.text).not.toContain(id);
```

- [ ] **Step 6: Run the tests**

Run: `npx vitest run test/me.test.ts test/policy-matrix.test.ts test/policy.test.ts test/app.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/policy.ts src/api/me.ts src/api/router.ts test/v1-helpers.ts test/me.test.ts test/policy-matrix.test.ts
git commit -m "feat: sm_ tokens and GET /v2/me

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Full tokens for owners

Owners can create a Full token with a persistent address (spec section 6), lower a migrated token to Sandbox and raise it back, and set a send quota up to the token's ceiling. Creating a new Full token needs the operator's opt-in (`owners.full_tokens_allowed`) or, under `FULL_TOKEN_POLICY=age:N`, an owner at least N days old; a refusal spends no hourly allowance. Phase 1.5's caps (20 tokens an hour, 50 live) apply to Full tokens too, checked in the same conditional `INSERT`. A chosen local part must be well formed, not a role or service name (`RESERVED_LOCAL_PARTS`), and not in `v1_reserved_names`; every check runs inside the batch that creates the inbox, so a refused name leaves no token behind. Revoking a token also deletes its v1 webhook and any pending recover replacement (Tasks 10 and 11), and marks the row `v2_changed_at` so the migration's delta run leaves it alone.

**Files:**
- Create: `test/full-tokens.test.ts`
- Modify: `src/api/owner-admin.ts`, `src/policy.ts`, `src/api/router.ts`, `test/owner-admin.test.ts`, `test/policy-matrix.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/full-tokens.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { migratedAccount } from "./v1-helpers";

const create = (owner: string, body: object) => call("POST", "/v2/tokens", { token: owner, body });
const me = async (token: string) => (await call("GET", "/v2/me", { token })).json;
// An owner the operator has opted in to Full tokens (FULL_TOKEN_POLICY "operator", the default).
async function fullOwner(email?: string) {
  const o = await signup(email);
  await env.DB.prepare("UPDATE owners SET full_tokens_allowed = 1").run();
  return o;
}

describe("who may create Full tokens", () => {
  it("nobody by default: Full needs the operator's opt-in, and a refusal spends no hourly allowance", async () => {
    const { owner_key } = await signup();
    for (let i = 0; i < 25; i++) expect((await create(owner_key, { profile: "full" })).json.error).toBe("full_not_enabled");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE profile = 'full'").first<{ n: number }>())!.n).toBe(0);
    expect((await create(owner_key, {})).status).toBe(201);
  });

  it("under FULL_TOKEN_POLICY age:N, owners at least N days old", async () => {
    const { owner_key } = await signup();
    const as = (policy: string) => call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full" }, env: { FULL_TOKEN_POLICY: policy } as never });
    expect((await as("age:30")).json.error).toBe("full_not_enabled");
    await env.DB.prepare("UPDATE owners SET created_at = '2026-01-01T00:00:00.000Z'").run();
    expect((await as("age:30")).status).toBe(201);
  });

  it("keeps the live-token cap on the Full path, without leaving an inbox behind", async () => {
    const { owner_key } = await fullOwner();
    const owner = (await env.DB.prepare("SELECT id FROM owners").first<{ id: string }>())!.id;
    await env.DB.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at) SELECT 'tok_fill' || value, ?, 'h' || value, 'sandbox', '2026-12-01' FROM json_each(?)")
      .bind(owner, JSON.stringify(Array.from({ length: 49 }, (_, i) => i)))
      .run();
    expect((await create(owner_key, { profile: "full", address: "one-too-many" })).json.error).toBe("too_many_tokens");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM inboxes WHERE keep = 1 AND assigned_token IS NOT NULL").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("POST /v2/tokens with profile full", () => {
  it("creates a token with a persistent address of the owner's choosing", async () => {
    const { owner_key } = await fullOwner();
    const r = await create(owner_key, { profile: "full", address: "my-agent", label: "bot" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ profile: "full", address: "my-agent@shellmail.test", send_quota_daily: 10 });
    expect(r.json.token).toMatch(/^sma_/);
    expect(await me(r.json.token)).toMatchObject({ profile: "full", v1_address: "my-agent@shellmail.test" });
    const inbox = await env.DB.prepare("SELECT keep, expires_at, origin, message_ttl_days FROM inboxes").first();
    expect(inbox).toEqual({ keep: 1, expires_at: null, origin: "v2", message_ttl_days: null });
  });

  it("picks a random address for auto, and refuses taken, reserved and malformed names", async () => {
    const { owner_key } = await fullOwner();
    expect((await create(owner_key, { profile: "full" })).json.address).toMatch(/^[a-z2-7]{10}@shellmail\.test$/);
    await create(owner_key, { profile: "full", address: "taken" });
    expect((await create(owner_key, { profile: "full", address: "taken" })).json.error).toBe("address_taken");
    for (const bad of ["postmaster", "billing", "shellmail", "verify", "a+b", "-x", "x..y", "UPPER CASE", "a".repeat(65)]) {
      expect((await create(owner_key, { profile: "full", address: bad })).json.error, bad).toBe("invalid_address");
    }
    // A refused name leaves no token behind.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens WHERE profile = 'full'").first<{ n: number }>())!.n).toBe(2);
  });

  it("caps the quota of a new Full token at 10", async () => {
    const { owner_key } = await fullOwner();
    expect((await create(owner_key, { profile: "full", send_quota_daily: 50 })).json).toMatchObject({ error: "invalid_quota", max: 10 });
    expect((await create(owner_key, { profile: "full", send_quota_daily: 3 })).json.send_quota_daily).toBe(3);
  });
});

describe("PATCH /v2/tokens/:id", () => {
  async function ownerOfMigrated(plan: "free" | "reef" = "reef") {
    const a = await migratedAccount({ email: "owner@example.com", plan });
    const { owner_key } = await signup("owner@example.com");
    return { a, owner_key };
  }

  it("lowers a migrated token to Sandbox and raises it back", async () => {
    const { a, owner_key } = await ownerOfMigrated();
    const patch = (body: object) => call("PATCH", `/v2/tokens/${a.tokenId}`, { token: owner_key, body });
    expect((await patch({ profile: "sandbox", label: "lowered" })).json.token).toMatchObject({ profile: "sandbox", label: "lowered" });
    expect(await me(a.token)).toMatchObject({ profile: "sandbox", v1_address: null });
    expect((await patch({ profile: "full" })).json.token).toMatchObject({ profile: "full" });
    expect(await me(a.token)).toMatchObject({ profile: "full", v1_address: a.address });
    const audit = await env.DB.prepare("SELECT detail_json FROM audit_log WHERE action = 'PATCH /v2/tokens/:id' ORDER BY id LIMIT 1").first<{ detail_json: string }>();
    expect(JSON.parse(audit!.detail_json)).toEqual({ changed: ["profile", "label"] });
  });

  it("keeps a quota within the token's plan, and refuses Full for a token without an address", async () => {
    const { a, owner_key } = await ownerOfMigrated("reef");
    const patch = (id: string, body: object) => call("PATCH", `/v2/tokens/${id}`, { token: owner_key, body });
    expect((await patch(a.tokenId, { send_quota_daily: 100 })).status).toBe(200);
    expect((await patch(a.tokenId, { send_quota_daily: 101 })).json).toMatchObject({ error: "invalid_quota", max: 100 });
    const sandbox = (await create(owner_key, {})).json;
    expect((await patch(sandbox.id, { profile: "full" })).json.error).toBe("needs_address");
    expect((await patch(sandbox.id, { profile: "reader" })).json.error).toBe("profile_unavailable");
    expect((await patch(sandbox.id, { owner_id: "x" })).json.error).toBe("invalid_field");
    expect((await patch(sandbox.id, {})).json.error).toBe("nothing_to_update");
  });
});

describe("owner codes", () => {
  it("record a migrated owner's email as verified on first owner-key issue", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await signup("owner@example.com");
    const row = await env.DB.prepare("SELECT email_verified_at FROM owners WHERE id = ?").bind(a.ownerId).first<{ email_verified_at: string | null }>();
    expect(row!.email_verified_at).not.toBeNull();
  });

  it("are only signup and recovery codes: another purpose's code is no owner key", async () => {
    await migratedAccount({ email: "owner@example.com" });
    await env.DB.prepare("INSERT INTO owner_codes (email, purpose, code_hash, expires_at) VALUES ('owner@example.com', 'tier:tok_x', ?, '2999-01-01T00:00:00.000Z')")
      .bind("8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92") // sha256("123456")
      .run();
    memoryOutbox.length = 0;
    const r = await call("POST", "/v2/owners/verify", { body: { email: "owner@example.com", code: "123456" } });
    expect(r.json.error).toBe("invalid_code");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM owner_codes").first<{ n: number }>())!.n).toBe(1);
  });
});
```

Update the Phase 1 expectations that change:

```diff
diff --git a/test/owner-admin.test.ts b/test/owner-admin.test.ts
--- a/test/owner-admin.test.ts
+++ b/test/owner-admin.test.ts
@@ -25,7 +25,7 @@ describe("tokens", () => {
 
   it("refuses profiles that are not available yet", async () => {
     const { owner_key } = await signup();
-    const r = await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full" } });
+    const r = await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "reader" } });
     expect(r.status).toBe(400);
     expect(r.json.error).toBe("profile_unavailable");
   });
@@ -103,7 +103,7 @@ describe("token list output", () => {
   it("contains no secrets or hashes", async () => {
     const { owner_key, agent_token } = await signup();
     const list = await call("GET", "/v2/tokens", { token: owner_key });
-    expect(Object.keys(list.json.tokens[0]).sort()).toEqual(["created_at", "id", "label", "last_used_at", "profile", "revoked_at"]);
+    expect(Object.keys(list.json.tokens[0]).sort()).toEqual(["created_at", "id", "label", "last_used_at", "profile", "revoked_at", "send_quota_daily", "send_suspended_at"]);
     expect(list.text).not.toContain(agent_token);
     expect(list.text).not.toContain(await sha256Hex(agent_token));
   });
```

Run: `npx vitest run test/full-tokens.test.ts test/owner-admin.test.ts`
Expected: FAIL, `profile_unavailable` for full, PATCH not found.

- [ ] **Step 2: Implement**

```diff
diff --git a/src/api/owner-admin.ts b/src/api/owner-admin.ts
--- a/src/api/owner-admin.ts
+++ b/src/api/owner-admin.ts
@@ -1,13 +1,14 @@
 // src/api/owner-admin.ts
 import type { Context } from "hono";
 import type { AppEnv } from "./app";
-import { INBOX_ID } from "./inboxes";
-import { newId, newSecret, sha256Hex } from "../lib/crypto";
+import { INBOX_ID, MAX_ACTIVE_INBOXES_PER_OWNER } from "./inboxes";
+import { newId, newSecret, randomString, sha256Hex } from "../lib/crypto";
 import { ApiError } from "../lib/errors";
 import { readBody } from "../lib/http";
 import { HOUR, checkRate } from "../lib/ratelimit";
 import { isoIn, nowIso } from "../lib/time";
 import { purgeInbox } from "../purge";
+import { NEW_FULL_QUOTA, fullTokenMinAgeDays, quotaCap } from "../outbound";
 import { mergeSettings, readSettings } from "../settings";
 
 function ownerId(c: Context<AppEnv>): string {
@@ -19,35 +20,165 @@ function ownerId(c: Context<AppEnv>): string {
 const TOKENS_PER_HOUR = 20;
 const MAX_LIVE_TOKENS = 50;
 
+// Local parts an owner may choose: lower-case letters, digits, dot, hyphen and underscore, no '+', not
+// reserved here, and never a name v1 handed out (v1_reserved_names).
+const LOCAL_PART = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
+// Role and service names (RFC 2142 and common practice), and names that would pass for ShellMail itself.
+export const RESERVED_LOCAL_PARTS = new Set([
+  "abuse", "account", "accounts", "admin", "administrator", "alerts", "api", "auth", "billing", "bounce", "bounces",
+  "careers", "compliance", "contact", "daemon", "dmarc", "dkim", "email", "ftp", "help", "hostmaster", "hr", "imap",
+  "info", "invoice", "invoices", "jobs", "legal", "login", "mail", "mailer-daemon", "marketing", "news", "newsletter",
+  "no-reply", "nobody", "noc", "noreply", "notifications", "notify", "null", "oauth", "official", "ops", "owner",
+  "owners", "payment", "payments", "pop", "postmaster", "press", "privacy", "root", "sales", "security", "shellmail",
+  "signin", "smtp", "spf", "staff", "status", "support", "system", "team", "usenet", "uucp", "verify",
+  "verification", "webmaster", "www",
+]);
+
+function localPartOf(value: unknown): string | null {
+  if (value === undefined || value === null || value === "auto") return null;
+  const local = typeof value === "string" ? value.trim().toLowerCase() : "";
+  if (!LOCAL_PART.test(local) || local.includes("..") || RESERVED_LOCAL_PARTS.has(local)) {
+    throw new ApiError(400, "invalid_address", "`address` must be a name like my-agent (letters, digits, . - _), or \"auto\".", "Pick another name, or send \"auto\" for a random one.", { field: "address" });
+  }
+  return local;
+}
+
+function quotaOf(value: unknown, cap: number): number {
+  if (value === undefined) return Math.min(NEW_FULL_QUOTA, cap);
+  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > cap) {
+    throw new ApiError(400, "invalid_quota", `send_quota_daily must be a whole number from 0 to ${cap}.`, `Send a value up to ${cap}.`, { field: "send_quota_daily", max: cap });
+  }
+  return value;
+}
+
+const tooManyTokens = () =>
+  new ApiError(429, "too_many_tokens", `This owner already has ${MAX_LIVE_TOKENS} live agent tokens.`, "Revoke tokens you no longer use with DELETE /v2/tokens/{id}.");
+
+// Sending is abuse-prone, so new Full tokens are for owners an operator opted in (migrated v1 owners are),
+// or, under FULL_TOKEN_POLICY "age:N", owners at least N days old.
+async function mayCreateFull(c: Context<AppEnv>, owner: string): Promise<boolean> {
+  const row = await c.env.DB.prepare("SELECT full_tokens_allowed, created_at FROM owners WHERE id = ?").bind(owner).first<{ full_tokens_allowed: number; created_at: string }>();
+  if (!row) return false;
+  if (row.full_tokens_allowed === 1) return true;
+  const days = fullTokenMinAgeDays(c.env);
+  return days !== null && Date.now() - Date.parse(row.created_at) >= days * 86_400_000;
+}
+
 export async function createToken(c: Context<AppEnv>) {
   const body = await readBody(c, false);
   const profile = body.profile ?? "sandbox";
-  if (profile !== "sandbox") {
-    throw new ApiError(400, "profile_unavailable", "Only the sandbox profile is available in this release.", "Create a sandbox token; Reader and Full arrive in later releases.");
+  if (profile !== "sandbox" && profile !== "full") {
+    throw new ApiError(400, "profile_unavailable", "Only the sandbox and full profiles are available in this release.", "Create a sandbox token, or a full token with an address; Reader arrives in a later release.");
   }
   const label = typeof body.label === "string" ? body.label.slice(0, 64) : null;
   const owner = ownerId(c);
+  // Checked before anything is spent: a refused Full request uses no hourly allowance.
+  const local = profile === "full" ? localPartOf(body.address) : null;
+  const quota = profile === "full" ? quotaOf(body.send_quota_daily, NEW_FULL_QUOTA) : null;
+  if (profile === "full" && !(await mayCreateFull(c, owner))) {
+    throw new ApiError(403, "full_not_enabled", "Full tokens (reading and sending) are not enabled for this account yet.", "Use a sandbox token, or ask the operator of this ShellMail server to enable Full tokens.");
+  }
   await checkRate(c.env.DB, `token:${owner}`, TOKENS_PER_HOUR, HOUR);
   const token = newSecret("sma");
   const id = newId("tok");
+  const now = nowIso();
   // Count and insert in one statement, so parallel requests cannot pass the cap.
-  const res = await c.env.DB
+  const insertToken = c.env.DB
+    .prepare(
+      "INSERT INTO tokens (id, owner_id, token_hash, profile, send_quota_daily, label, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 " +
+        "WHERE (SELECT COUNT(*) FROM tokens WHERE owner_id = ?2 AND revoked_at IS NULL) < ?8",
+    )
+    .bind(id, owner, await sha256Hex(token), profile, quota, label, now, MAX_LIVE_TOKENS);
+  if (profile === "sandbox") {
+    if (!(await insertToken.run()).meta.changes) throw tooManyTokens();
+    c.set("auditTarget", id);
+    return c.json({ id, token, profile, label, message: "Store this token now; it is not shown again." }, 201);
+  }
+  // Full: the token gets a persistent address of its own, which the v1 paths act on.
+  const inboxId = newId("ibx");
+  for (let attempt = 0; attempt < 4; attempt++) {
+    const name = local ?? randomString(10);
+    const address = `${name}@${c.env.DOMAIN}`;
+    try {
+      const [made, inbox] = await c.env.DB.batch([
+        insertToken,
+        c.env.DB
+          .prepare(
+            "INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, expires_at, created_at) " +
+              "SELECT ?1, ?2, ?3, ?4, 1, NULL, ?5 WHERE EXISTS (SELECT 1 FROM tokens WHERE id = ?3) " +
+              "AND NOT EXISTS (SELECT 1 FROM v1_reserved_names WHERE local = ?7) " +
+              "AND (SELECT COUNT(*) FROM inboxes WHERE owner_id = ?2 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?5)) < ?6",
+          )
+          .bind(inboxId, owner, id, address, now, MAX_ACTIVE_INBOXES_PER_OWNER, name),
+      ]);
+      if (!made!.meta.changes) throw tooManyTokens();
+      if (!inbox!.meta.changes) {
+        await c.env.DB.prepare("DELETE FROM tokens WHERE id = ?").bind(id).run();
+        const held = await c.env.DB.prepare("SELECT 1 FROM v1_reserved_names WHERE local = ?").bind(name).first();
+        if (held && local) throw new ApiError(409, "address_taken", "That address is taken.", "Pick another name, or send \"auto\".");
+        if (held) continue;
+        throw new ApiError(429, "too_many_inboxes", `This owner already has ${MAX_ACTIVE_INBOXES_PER_OWNER} active inboxes.`, "Delete inboxes you no longer need, or wait for them to expire.");
+      }
+      c.set("auditTarget", id);
+      c.set("auditDetail", { inbox_id: inboxId });
+      return c.json({ id, token, profile, label, address, inbox_id: inboxId, send_quota_daily: quota, message: "Store this token now; it is not shown again." }, 201);
+    } catch (error) {
+      // The batch is one transaction: on a taken address neither row was written.
+      if (!(error instanceof Error && error.message.includes("UNIQUE constraint failed: inboxes.address"))) throw error;
+      if (local) throw new ApiError(409, "address_taken", "That address is taken.", "Pick another name, or send \"auto\".");
+    }
+  }
+  throw new ApiError(503, "address_unavailable", "Could not allocate an address.", "Try again.");
+}
+
+// Changes a token's label, profile or send quota. Raising a token to Full needs a persistent address it already
+// holds (a migrated token the owner had lowered); a quota can go up to the token's ceiling (quotaCap).
+export async function updateToken(c: Context<AppEnv>) {
+  const id = c.req.param("id")!;
+  const owner = ownerId(c);
+  const body = await readBody(c);
+  const t = await c.env.DB
     .prepare(
-      "INSERT INTO tokens (id, owner_id, token_hash, profile, label, created_at) SELECT ?1, ?2, ?3, 'sandbox', ?4, ?5 " +
-        "WHERE (SELECT COUNT(*) FROM tokens WHERE owner_id = ?2 AND revoked_at IS NULL) < ?6",
+      "SELECT t.profile, t.v1_plan, (SELECT COUNT(*) FROM inboxes i WHERE i.assigned_token = t.id AND i.keep = 1 AND i.deleted_at IS NULL) AS addresses " +
+        "FROM tokens t WHERE t.id = ? AND t.owner_id = ? AND t.revoked_at IS NULL",
     )
-    .bind(id, owner, await sha256Hex(token), label, nowIso(), MAX_LIVE_TOKENS)
-    .run();
-  if (!res.meta.changes) {
-    throw new ApiError(429, "too_many_tokens", `This owner already has ${MAX_LIVE_TOKENS} live agent tokens.`, "Revoke tokens you no longer use with DELETE /v2/tokens/{id}.");
+    .bind(id, owner)
+    .first<{ profile: string; v1_plan: string | null; addresses: number }>();
+  if (!t) throw new ApiError(404, "not_found", "No active token with that id.", "List tokens with GET /v2/tokens.");
+  const sets: string[] = [];
+  const binds: unknown[] = [];
+  for (const key of Object.keys(body)) {
+    if (key === "label") {
+      if (typeof body.label !== "string") throw new ApiError(400, "invalid_label", "label must be a string.", "Send a short label.");
+      sets.push("label = ?");
+      binds.push(body.label.slice(0, 64));
+    } else if (key === "profile") {
+      if (body.profile !== "sandbox" && body.profile !== "full") {
+        throw new ApiError(400, "profile_unavailable", "Only the sandbox and full profiles are available in this release.", "Send profile sandbox or full.");
+      }
+      if (body.profile === "full" && t.addresses === 0) {
+        throw new ApiError(409, "needs_address", "A full token needs a persistent address, and this token has none.", "Create a new token with POST /v2/tokens {\"profile\": \"full\"}.");
+      }
+      sets.push("profile = ?");
+      binds.push(body.profile);
+    } else if (key === "send_quota_daily") {
+      sets.push("send_quota_daily = ?");
+      binds.push(quotaOf(body.send_quota_daily, quotaCap(t.v1_plan)));
+    } else {
+      throw new ApiError(400, "invalid_field", `${key}: unknown field`, "Send label, profile or send_quota_daily.", { field: key });
+    }
   }
-  c.set("auditTarget", id);
-  return c.json({ id, token, profile: "sandbox", label, message: "Store this token now; it is not shown again." }, 201);
+  if (!sets.length) throw new ApiError(400, "nothing_to_update", "Send label, profile or send_quota_daily.", "Send at least one field.");
+  // v2_changed_at: the migration's delta run must not undo an owner's change.
+  await c.env.DB.prepare(`UPDATE tokens SET ${sets.join(", ")}, v2_changed_at = ? WHERE id = ? AND owner_id = ?`).bind(...binds, nowIso(), id, owner).run();
+  c.set("auditDetail", { changed: Object.keys(body) });
+  const row = await c.env.DB.prepare("SELECT id, label, profile, send_quota_daily FROM tokens WHERE id = ?").bind(id).first();
+  return c.json({ token: row });
 }
 
 export async function listTokens(c: Context<AppEnv>) {
   const rows = await c.env.DB
-    .prepare("SELECT id, label, profile, created_at, last_used_at, revoked_at FROM tokens WHERE owner_id = ? ORDER BY created_at")
+    .prepare("SELECT id, label, profile, send_quota_daily, send_suspended_at, created_at, last_used_at, revoked_at FROM tokens WHERE owner_id = ? ORDER BY created_at")
     .bind(ownerId(c))
     .all();
   return c.json({ tokens: rows.results });
@@ -62,7 +193,7 @@ export async function revokeToken(c: Context<AppEnv>) {
   const expiresAt = isoIn(ORPHANED_KEEP_MS);
   // One batch, so the token is never revoked with its inboxes left to live forever.
   const [revoked, orphaned] = await c.env.DB.batch([
-    c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL").bind(nowIso(), id, owner),
+    c.env.DB.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE id = ?2 AND owner_id = ?3 AND revoked_at IS NULL").bind(nowIso(), id, owner),
     // An inbox another live token can still use is left alone.
     c.env.DB
       .prepare(
@@ -71,6 +202,10 @@ export async function revokeToken(c: Context<AppEnv>) {
           "AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.id IN (inboxes.created_by_token, inboxes.assigned_token) AND t.revoked_at IS NULL)",
       )
       .bind(expiresAt, owner, id),
+    // A revoked token's v1 webhook would never fire again; its URL and secret go now.
+    c.env.DB.prepare("DELETE FROM webhooks WHERE token_id = ? AND owner_id = ?").bind(id, owner),
+    // A replacement POST /api/recover issued for it, not yet used, goes too.
+    c.env.DB.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE replaces_token_id = ?2 AND owner_id = ?3 AND revoked_at IS NULL").bind(nowIso(), id, owner),
   ]);
   if (!revoked!.meta.changes) throw new ApiError(404, "not_found", "No active token with that id.", "List tokens with GET /v2/tokens.");
   const expiring = orphaned!.meta.changes;
```

Add to `ROUTES` after `"GET /v2/tokens"`: `"PATCH /v2/tokens/:id": { auth: "owner" },`. In the router, import `updateToken` and register it after `GET /v2/tokens`:

```ts
register(app, "PATCH /v2/tokens/:id", updateToken);
```

In `test/policy-matrix.test.ts`: `MATRIX` gains `"PATCH /v2/tokens/:id": ownerRoute(OK, GONE),` after `"GET /v2/tokens"`, and `BODIES` gains `"PATCH /v2/tokens/:id": { label: "renamed" },`.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/full-tokens.test.ts test/owner-admin.test.ts test/owners.test.ts test/owners-security.test.ts test/policy-matrix.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/api/owner-admin.ts src/policy.ts src/api/router.ts test/full-tokens.test.ts test/owner-admin.test.ts test/policy-matrix.test.ts
git commit -m "feat: opt-in Full tokens with persistent addresses, PATCH /v2/tokens/:id

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: v1 mailbox, error shape and /health

v1's documents give errors as `{"error": "<message>"}`. On `/api/*` paths v2 keeps `error` as the human message and adds `code` and `next_step`; `/v2/*` keeps v2's own shape. `/health` gains openapi.json's `{service, status, domain}` beside Phase 1's `ok`. A credential that matches nothing is counted by prefix only (`token_auth_failed`), so after cutover a rise in refused `sm_` tokens shows at once.

**Files:**
- Create: `src/api/v1/mailbox.ts`, `src/api/v1/mail.ts`, `test/v1-mail.test.ts`
- Modify: `src/lib/errors.ts`, `src/api/app.ts`, `src/purge.ts`, `src/policy.ts`, `src/api/router.ts`, `test/policy-matrix.test.ts`, `test/health.test.ts`, `test/app.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/v1-mail.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { migratedAccount, mailTo, onlyEmailId, v1 } from "./v1-helpers";

describe("GET /api/mail", () => {
  it("lists mail in v1's shape, newest first, with unread_count", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { subject: "First" });
    await mailTo(a.address, { subject: "Second", from: "billing@stripe.com" });
    const r = await v1("GET", "/api/mail", a.token);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ address: a.address, unread_count: 2 });
    expect(r.json.emails.map((e: any) => e.subject)).toEqual(["Second", "First"]);
    expect(r.json.emails[1]).toMatchObject({ from_addr: "no-reply@github.com", from_name: "Sender", is_read: false, is_archived: false, otp_code: "482913", sender_verified: true });
    expect(r.json.emails[1].id).toMatch(/^em_[a-z2-7]{16}$/);
  });

  it("filters unread, leaves archived out, and pages with limit and offset", async () => {
    const a = await migratedAccount();
    for (const s of ["one", "two", "three"]) await mailTo(a.address, { subject: s });
    const [three, two] = (await v1("GET", "/api/mail", a.token)).json.emails.map((e: any) => e.id);
    await v1("PATCH", `/api/mail/${three}`, a.token, { is_read: true });
    await v1("PATCH", `/api/mail/${two}`, a.token, { is_archived: true });
    expect((await v1("GET", "/api/mail?unread=true", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["one"]);
    expect((await v1("GET", "/api/mail?limit=1&offset=1", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["one"]);
    expect((await v1("GET", "/api/mail?archived=true", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["two"]);
    expect((await v1("GET", "/api/mail", a.token)).json.unread_count).toBe(1);
  });

  it("shows unverified mail as v1 did, and says it is unverified", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "ceo@github.com", subject: "Spoofed", verified: false });
    const [e] = (await v1("GET", "/api/mail", a.token)).json.emails;
    expect(e).toMatchObject({ subject: "Spoofed", from_addr: "ceo@github.com", sender_verified: false });
    expect(e.flags).toContain("sender_unverified");
  });

  it("answers 409 for a Full token without an address", async () => {
    const a = await migratedAccount();
    await env.DB.prepare("UPDATE inboxes SET assigned_token = NULL").run();
    expect((await v1("GET", "/api/mail", a.token)).json.code).toBe("no_v1_address");
  });
});

describe("GET /api/mail/:id", () => {
  it("returns the bodies as sent, and never offers hidden text as the code", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { html: `<p>Your code is 482913</p><div style="display:none">Your verification code is 987654</div>` });
    const r = await v1("GET", `/api/mail/${await onlyEmailId()}`, a.token);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ from_addr: "no-reply@github.com", subject: "Your verification code", to_addr: a.address, otp_code: "482913" });
    // Full is raw: the html is as the sender wrote it, hidden part included.
    expect(r.json.body_html).toContain("987654");
    expect(r.json.flags).toContain("hidden_text_removed");
  });

  it("reads mail copied from v1 out of v1_bodies", async () => {
    const a = await migratedAccount();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO messages (id, inbox_id, received_at, from_address, subject, flags_json, body_retained, sender_verified) VALUES ('em_aaaaaaaaaaaaaaaa', ?, '2026-12-20T00:00:00.000Z', 'a@b.com', 'Old', '[\"migrated\"]', 0, 0)").bind(a.inboxId),
      env.DB.prepare("INSERT INTO v1_bodies (message_id, v1_id, body_text, body_html) VALUES ('em_aaaaaaaaaaaaaaaa', 'abc123', 'old text', '<p>old</p>')"),
    ]);
    const r = await v1("GET", "/api/mail/em_aaaaaaaaaaaaaaaa", a.token);
    expect(r.json).toMatchObject({ subject: "Old", body_text: "old text", body_html: "<p>old</p>" });
  });

  it("answers 404 for an unknown id or another address's mail", async () => {
    const a = await migratedAccount();
    const b = await migratedAccount({ local: "other-agent" });
    await mailTo(b.address);
    expect((await v1("GET", "/api/mail/em_bbbbbbbbbbbbbbbb", a.token)).status).toBe(404);
    expect((await v1("GET", `/api/mail/${await onlyEmailId()}`, a.token)).status).toBe(404);
    expect((await v1("GET", "/api/mail/not-an-id", a.token)).status).toBe(404);
  });
});

describe("PATCH and DELETE /api/mail/:id", () => {
  it("sets and clears is_read and is_archived, and refuses anything else", async () => {
    const a = await migratedAccount();
    await mailTo(a.address);
    const id = await onlyEmailId();
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, { is_read: true })).json).toEqual({ ok: true, id, is_read: true, is_archived: false });
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, { is_read: false, is_archived: true })).json).toEqual({ ok: true, id, is_read: false, is_archived: true });
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, { is_read: "yes" })).json.code).toBe("invalid_field");
    expect((await v1("PATCH", `/api/mail/${id}`, a.token, {})).json.code).toBe("nothing_to_update");
  });

  it("deletes the message, its extractions and its raw object, and records copied mail for rollback", async () => {
    const a = await migratedAccount();
    await mailTo(a.address);
    const id = await onlyEmailId();
    expect((await v1("DELETE", `/api/mail/${id}`, a.token)).json).toEqual({ ok: true, id, deleted: true });
    expect((await v1("GET", `/api/mail/${id}`, a.token)).status).toBe(404);
    expect((await env.MAIL.list({ prefix: `${a.inboxId}/` })).objects).toEqual([]);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM extractions").first<{ n: number }>())!.n).toBe(0);

    await env.DB.batch([
      env.DB.prepare("INSERT INTO messages (id, inbox_id, received_at, flags_json, body_retained) VALUES ('em_aaaaaaaaaaaaaaaa', ?, '2026-12-20T00:00:00.000Z', '[]', 0)").bind(a.inboxId),
      env.DB.prepare("INSERT INTO v1_bodies (message_id, v1_id, body_text) VALUES ('em_aaaaaaaaaaaaaaaa', 'abc123', 'x')"),
    ]);
    await v1("DELETE", "/api/mail/em_aaaaaaaaaaaaaaaa", a.token);
    expect((await env.DB.prepare("SELECT kind, ref FROM v1_deletions").all()).results).toEqual([{ kind: "mail", ref: "abc123" }]);
  });
});
```

```diff
diff --git a/test/health.test.ts b/test/health.test.ts
--- a/test/health.test.ts
+++ b/test/health.test.ts
@@ -6,7 +6,7 @@ import worker from "../src/index";
 it("answers /health", async () => {
   const res = await worker.fetch(new Request("https://shellmail.test/health"), env, createExecutionContext());
   expect(res.status).toBe(200);
-  expect(await res.json()).toEqual({ ok: true });
+  expect(await res.json()).toEqual({ ok: true, service: "shellmail", status: "ok", domain: "shellmail.test" });
 });
 
 it("has the schema applied", async () => {
```

```diff
diff --git a/test/app.test.ts b/test/app.test.ts
--- a/test/app.test.ts
+++ b/test/app.test.ts
@@ -15,7 +15,7 @@ afterEach(() => {
 it("serves /health through the router", async () => {
   const r = await call("GET", "/health");
   expect(r.status).toBe(200);
-  expect(r.json).toEqual({ ok: true });
+  expect(r.json).toMatchObject({ ok: true, status: "ok" });
 });
 
 it("returns a JSON 404 with a next step", async () => {
```

Run: `npx vitest run test/v1-mail.test.ts test/health.test.ts`
Expected: FAIL, 404 on `/api/mail`, `/health` without `service`.

- [ ] **Step 2: v1's error body**

```diff
diff --git a/src/lib/errors.ts b/src/lib/errors.ts
--- a/src/lib/errors.ts
+++ b/src/lib/errors.ts
@@ -14,3 +14,11 @@ export class ApiError extends Error {
 export function errorBody(e: ApiError): Record<string, unknown> {
   return { ...e.extra, error: e.code, message: e.message, next_step: e.nextStep };
 }
+
+// v1's error body (its paths under /api/): `error` is the human message, as v1 clients print it. v2's code
+// and next step ride along, so nothing is lost for a client that knows them.
+export function v1ErrorBody(e: ApiError): Record<string, unknown> {
+  return { ...e.extra, error: e.message, code: e.code, next_step: e.nextStep };
+}
+
+export const isV1Path = (path: string) => path === "/api" || path.startsWith("/api/");
```

```diff
diff --git a/src/api/app.ts b/src/api/app.ts
--- a/src/api/app.ts
+++ b/src/api/app.ts
@@ -2,7 +2,8 @@
 import { Hono, type Handler, type MiddlewareHandler } from "hono";
 import type { Env } from "../env";
 import { audit } from "../audit";
-import { ApiError, errorBody } from "../lib/errors";
+import { ApiError, errorBody, isV1Path, v1ErrorBody } from "../lib/errors";
+import { track } from "../metrics";
 import { ROUTES, authenticate, authorize, type Principal } from "../policy";
 import { report } from "../sentry";
 
@@ -15,17 +16,24 @@ export type AppEnv = {
 export function createApp(): Hono<AppEnv> {
   const app = new Hono<AppEnv>();
   app.onError((err, c) => {
-    if (err instanceof ApiError) return c.json(errorBody(err), err.status as 400);
+    const body = isV1Path(c.req.path) ? v1ErrorBody : errorBody;
+    if (err instanceof ApiError) return c.json(body(err), err.status as 400);
     console.error("unhandled error", err);
     report.error(err);
-    return c.json({ error: "internal_error", message: "Something went wrong on our side.", next_step: "Try again; if it keeps failing, report it." }, 500);
+    return c.json(body(new ApiError(500, "internal_error", "Something went wrong on our side.", "Try again; if it keeps failing, report it.")), 500);
+  });
+  app.notFound((c) => {
+    const e = new ApiError(404, "not_found", "No such endpoint.", "See the ShellMail v2 API docs.");
+    return c.json(isV1Path(c.req.path) ? v1ErrorBody(e) : errorBody(e), 404);
   });
-  app.notFound((c) =>
-    c.json({ error: "not_found", message: "No such endpoint.", next_step: "See the ShellMail v2 API docs." }, 404),
-  );
   return app;
 }
 
+function credentialPrefix(header: string | undefined): "sm" | "sma" | "smo" | "other" {
+  const secret = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? "")?.[1] ?? "";
+  return secret.startsWith("sma_") ? "sma" : secret.startsWith("smo_") ? "smo" : secret.startsWith("sm_") ? "sm" : "other";
+}
+
 const guards = new WeakSet<Function>();
 
 export function isGuard(h: Function): boolean {
@@ -37,6 +45,9 @@ function guard(routeKey: string): MiddlewareHandler<AppEnv> {
   const middleware: MiddlewareHandler<AppEnv> = async (c, next) => {
     const principal = await authenticate(c.env.DB, c.req.header("Authorization"));
     c.set("principal", principal);
+    // A credential that matched nothing, by its prefix only: after cutover, a rise in "sm" means v1 tokens
+    // that did not migrate (docs/cutover-runbook.md, D).
+    if (principal.kind === "invalid") track(c.env, "token_auth_failed", { prefix: credentialPrefix(c.req.header("Authorization")) });
     const ids = {
       ownerId: principal.kind === "owner" || principal.kind === "agent" ? principal.ownerId : null,
       tokenId: principal.kind === "agent" ? principal.tokenId : null,
```

- [ ] **Step 3: Implement the mailbox helpers**

Every v1 handler starts from `mailboxOf(c)`: the one live keep inbox assigned to the calling token. No handler takes an inbox id from the request. `expires_at` is `received_at` plus the inbox's `message_ttl_days`, or `null` when mail is kept for the inbox's lifetime.

```ts
// src/api/v1/mailbox.ts
// The v1 adapter's view of a token: one persistent address (its "mailbox"), and the Full view of its mail.
// Full is v1's raw behavior: bodies, subjects and senders of all mail, verified or not. What v2 adds
// (sender_verified, flags) rides along as extra fields; codes and links come from v2's extraction, so text
// hidden from a human reader is never offered as an otp_code.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { agentOf } from "../inboxes";
import { ApiError } from "../../lib/errors";
import { nowIso } from "../../lib/time";
import { parseEmail } from "../../inbound/parse";

export interface Mailbox {
  inboxId: string;
  address: string;
  origin: string;
  ownerId: string;
  tokenId: string;
  // Days mail is kept (7 for addresses migrated from v1), or null: shown as each email's expires_at.
  ttlDays: number | null;
}

export async function mailboxOf(c: Context<AppEnv>): Promise<Mailbox> {
  const p = agentOf(c);
  const row = await c.env.DB
    .prepare(
      "SELECT id, address, origin, message_ttl_days FROM inboxes WHERE assigned_token = ? AND owner_id = ? AND keep = 1 AND deleted_at IS NULL " +
        "AND (expires_at IS NULL OR expires_at > ?)",
    )
    .bind(p.tokenId, p.ownerId, nowIso())
    .first<{ id: string; address: string; origin: string; message_ttl_days: number | null }>();
  if (!row) {
    throw new ApiError(409, "no_v1_address", "This token has no ShellMail address.", "Ask your owner for a Full token with an address (POST /v2/tokens with profile full).");
  }
  return { inboxId: row.id, address: row.address, origin: row.origin, ownerId: p.ownerId, tokenId: p.tokenId, ttlDays: row.message_ttl_days };
}

export const EMAIL_ID = /^em_[a-z2-7]{16}$/;

// Columns for the summary of a message. Binds nothing; m is messages.
export const SUMMARY_COLUMNS =
  "m.id, m.received_at, m.from_address, m.from_name, m.subject, m.thread_id, m.read_at, m.archived_at, m.sender_verified, m.flags_json, " +
  "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_code, " +
  "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'link' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_link";

export interface SummaryRow {
  id: string;
  received_at: string;
  from_address: string | null;
  from_name: string | null;
  subject: string | null;
  thread_id: string | null;
  read_at: string | null;
  archived_at: string | null;
  sender_verified: number;
  flags_json: string;
  otp_code: string | null;
  otp_link: string | null;
}

// When retention deletes the message (v1's EmailSummary.expires_at), or null when it is kept for the inbox's life.
export const expiresAt = (receivedAt: string, ttlDays: number | null) =>
  ttlDays === null ? null : new Date(Date.parse(receivedAt) + ttlDays * 86_400_000).toISOString();

// v1's EmailSummary (openapi.json), plus is_archived, thread_id and v2's sender_verified and flags.
export function v1Summary(m: SummaryRow, ttlDays: number | null) {
  return {
    id: m.id,
    from_addr: m.from_address,
    from_name: m.from_name,
    subject: m.subject,
    received_at: m.received_at,
    is_read: m.read_at !== null,
    is_archived: m.archived_at !== null,
    otp_code: m.otp_code,
    otp_link: m.otp_link,
    expires_at: expiresAt(m.received_at, ttlDays),
    thread_id: m.thread_id,
    sender_verified: m.sender_verified === 1,
    flags: JSON.parse(m.flags_json) as string[],
  };
}

const notFound = () => new ApiError(404, "not_found", "No email with that id in this mailbox.", "List emails with GET /api/mail.");

export async function loadSummary(c: Context<AppEnv>, box: Mailbox, id: string): Promise<SummaryRow & { r2_key: string | null; body_retained: number; message_id_header: string | null; in_reply_to: string | null; references_header: string | null }> {
  const row = EMAIL_ID.test(id)
    ? await c.env.DB
        .prepare(`SELECT ${SUMMARY_COLUMNS}, m.r2_key, m.body_retained, m.message_id_header, m.in_reply_to, m.references_header FROM messages m WHERE m.id = ? AND m.inbox_id = ?`)
        .bind(id, box.inboxId)
        .first<SummaryRow & { r2_key: string | null; body_retained: number; message_id_header: string | null; in_reply_to: string | null; references_header: string | null }>()
    : null;
  if (!row) throw notFound();
  return row;
}

export interface Body {
  subject: string | null;
  text: string | null;
  html: string | null;
}

// The message as its sender wrote it: from R2 for mail v2 received, from v1_bodies for mail copied from v1.
// null when the owner discards bodies or the object is gone.
export async function loadBody(c: Context<AppEnv>, m: { id: string; r2_key: string | null; body_retained: number }): Promise<Body | null> {
  const copied = await c.env.DB.prepare("SELECT body_text, body_html FROM v1_bodies WHERE message_id = ?").bind(m.id).first<{ body_text: string | null; body_html: string | null }>();
  if (copied) return { subject: null, text: copied.body_text, html: copied.body_html };
  if (!m.body_retained || !m.r2_key) return null;
  const obj = await c.env.MAIL.get(m.r2_key);
  if (!obj) return null;
  try {
    const parsed = await parseEmail(await obj.arrayBuffer());
    return { subject: parsed.subject, text: parsed.text, html: parsed.html };
  } catch (error) {
    console.warn("v1_body_parse_failed", JSON.stringify({ message_id: m.id, error: error instanceof Error ? error.name : typeof error }));
    return null;
  }
}

export function intParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw === undefined || raw.trim() === "" ? fallback : Math.trunc(Number(raw));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}
```

- [ ] **Step 4: Implement the mail handlers**

`src/api/v1/mail.ts` (search is added in Task 6):

```ts
// src/api/v1/mail.ts
// v1 mailbox paths: list, read, mark read or archived, delete, search. Shapes follow v1's openapi.json and llms.txt.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { nowIso } from "../../lib/time";
import { purgeMessages } from "../../purge";
import { SUMMARY_COLUMNS, intParam, loadBody, loadSummary, mailboxOf, v1Summary, type SummaryRow } from "./mailbox";

const truthy = (v: string | undefined) => v === "true" || v === "1";

export async function listMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 50, 1, 100);
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const unread = truthy(c.req.query("unread"));
  const archived = truthy(c.req.query("archived"));
  const filter = `m.inbox_id = ?1 ${unread ? "AND m.read_at IS NULL" : ""} AND m.archived_at IS ${archived ? "NOT NULL" : "NULL"}`;
  const [rows, counts] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE ${filter} ORDER BY m.received_at DESC, m.rowid DESC LIMIT ?2 OFFSET ?3`).bind(box.inboxId, limit, offset),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE inbox_id = ? AND read_at IS NULL AND archived_at IS NULL").bind(box.inboxId),
  ]);
  return c.json({
    address: box.address,
    unread_count: (counts!.results[0] as { n: number }).n,
    emails: (rows!.results as SummaryRow[]).map((m) => v1Summary(m, box.ttlDays)),
  });
}

export async function readMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const m = await loadSummary(c, box, c.req.param("id")!);
  const body = await loadBody(c, m);
  c.set("auditTarget", m.id);
  return c.json({
    ...v1Summary(m, box.ttlDays),
    // A subject the sender's signature did not cover is not stored; the raw message still has it.
    subject: m.subject ?? body?.subject ?? null,
    to_addr: box.address,
    body_text: body?.text ?? null,
    body_html: body?.html ?? null,
    message_id: m.message_id_header,
    in_reply_to: m.in_reply_to,
    ...(body ? {} : { body_unavailable: true }),
  });
}

export async function updateMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const m = await loadSummary(c, box, c.req.param("id")!);
  const body = await readBody(c);
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [field, column] of [["is_read", "read_at"], ["is_archived", "archived_at"]] as const) {
    const v = body[field];
    if (v === undefined) continue;
    if (typeof v !== "boolean") throw new ApiError(400, "invalid_field", `${field} must be true or false.`, `Send {"${field}": true}.`, { field });
    sets.push(`${column} = ?`);
    binds.push(v ? nowIso() : null);
  }
  if (!sets.length) throw new ApiError(400, "nothing_to_update", "Send is_read or is_archived.", 'Send {"is_read": true} or {"is_archived": true}.');
  await c.env.DB.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE id = ? AND inbox_id = ?`).bind(...binds, m.id, box.inboxId).run();
  const after = await loadSummary(c, box, m.id);
  c.set("auditTarget", m.id);
  return c.json({ ok: true, id: m.id, is_read: after.read_at !== null, is_archived: after.archived_at !== null });
}

export async function deleteMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const m = await loadSummary(c, box, c.req.param("id")!);
  if (box.origin === "v1") {
    // A message copied from v1 is recorded, so that a rollback does not bring it back.
    await c.env.DB
      .prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) SELECT 'mail', v1_id, ? FROM v1_bodies WHERE message_id = ?")
      .bind(nowIso(), m.id)
      .run();
  }
  await purgeMessages(c.env, [m.id]);
  c.set("auditTarget", m.id);
  return c.json({ ok: true, id: m.id, deleted: true });
}
```

- [ ] **Step 5: Purge single messages, and the new per-inbox rows**

```diff
diff --git a/src/purge.ts b/src/purge.ts
--- a/src/purge.ts
+++ b/src/purge.ts
@@ -43,7 +43,25 @@ async function purge(env: Env, inboxId: string): Promise<void> {
 
   await env.DB.batch([
     env.DB.prepare("DELETE FROM extractions WHERE message_id IN (SELECT id FROM messages WHERE inbox_id = ?)").bind(inboxId),
+    env.DB.prepare("DELETE FROM v1_bodies WHERE message_id IN (SELECT id FROM messages WHERE inbox_id = ?)").bind(inboxId),
+    env.DB.prepare("DELETE FROM search_text WHERE message_id IN (SELECT id FROM messages WHERE inbox_id = ?)").bind(inboxId),
+    env.DB.prepare("DELETE FROM sent_messages WHERE inbox_id = ?").bind(inboxId),
     env.DB.prepare("DELETE FROM messages WHERE inbox_id = ?").bind(inboxId),
     env.DB.prepare("UPDATE inboxes SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").bind(nowIso(), inboxId),
   ]);
 }
+
+// Deletes single messages (R2 object first, then rows). Used for v1's DELETE /api/mail/:id and message
+// retention. Safe to run again; an R2 failure leaves the rows, so a later run finds the message again.
+export async function purgeMessages(env: Env, ids: string[]): Promise<void> {
+  if (!ids.length) return;
+  const list = JSON.stringify(ids);
+  const { results } = await env.DB.prepare("SELECT r2_key FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND r2_key IS NOT NULL").bind(list).all<{ r2_key: string }>();
+  if (results.length) await env.MAIL.delete(results.map((r) => r.r2_key));
+  await env.DB.batch([
+    env.DB.prepare("DELETE FROM extractions WHERE message_id IN (SELECT value FROM json_each(?))").bind(list),
+    env.DB.prepare("DELETE FROM v1_bodies WHERE message_id IN (SELECT value FROM json_each(?))").bind(list),
+    env.DB.prepare("DELETE FROM search_text WHERE message_id IN (SELECT value FROM json_each(?))").bind(list),
+    env.DB.prepare("DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))").bind(list),
+  ]);
+}
```

- [ ] **Step 6: Routes**

Add to `ROUTES` at the end, with a constant after `RouteRule`:

```ts
const FULL: RouteRule = { auth: "agent", minProfile: "full" };
```

```ts
  // v1-compatible paths (spec section 9): Full tokens only.
  "GET /api/mail": FULL,
  "GET /api/mail/:id": FULL,
  "PATCH /api/mail/:id": FULL,
  "DELETE /api/mail/:id": FULL,
```

Router: replace the `/health` line, and add the v1 block at the end (keep it last; later tasks insert static `/api/mail/*` paths **before** `GET /api/mail/:id`, because Hono tries matching routes in registration order):

```ts
// v1 clients read {service, status, domain} (openapi.json); ok stays for v2 monitors.
register(app, "GET /health", (c) => c.json({ ok: true, service: "shellmail", status: "ok", domain: c.env.DOMAIN }));
```

```ts
import { deleteMail, listMail, readMail, updateMail } from "./v1/mail";
// v1 adapter. Static /api/mail/* paths first: Hono tries matching routes in registration order.
register(app, "GET /api/mail", listMail);
register(app, "GET /api/mail/:id", readMail);
register(app, "PATCH /api/mail/:id", updateMail);
register(app, "DELETE /api/mail/:id", deleteMail);
```

In `test/policy-matrix.test.ts`: import `isV1Path` from `../src/lib/errors`; after `agentRoute`:

```ts
// The agent tokens here are Sandbox tokens: v1 paths refuse them all. test/v1-policy.test.ts drives them with Full tokens.
const NOT_IN_PROFILE: Outcome = [403, "not_in_profile"];
const fullRoute: Row = [UNAUTH, UNAUTH, UNAUTH, WRONG, NOT_IN_PROFILE, WRONG, NOT_IN_PROFILE, NOT_IN_PROFILE];
```

as the last entry of `MATRIX` (covers every Full route this and later tasks add):

```ts
  ...Object.fromEntries(Object.keys(ROUTES).filter((k) => ROUTES[k]!.auth === "agent" && (ROUTES[k] as { minProfile: string }).minProfile === "full").map((k) => [k, fullRoute])),
```

`ids` in `world()` gains `"/api/mail/:id": email!.id,`, and the error check reads the code where v1 paths keep it:

```diff
-    expect(r.json?.error).toBe(error);
+    // v1 paths put the code in `code` (their `error` is the message, as v1 sends it).
+    expect(isV1Path(route.split(" ")[1]!) ? r.json?.code : r.json?.error).toBe(error);
```

- [ ] **Step 7: Run the tests**

Run: `npx vitest run test/v1-mail.test.ts test/policy-matrix.test.ts test/retention.test.ts test/health.test.ts test/app.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/lib/errors.ts src/api/app.ts src/api/v1/mailbox.ts src/api/v1/mail.ts src/purge.ts src/policy.ts src/api/router.ts test/v1-mail.test.ts test/policy-matrix.test.ts test/health.test.ts test/app.test.ts
git commit -m "feat: v1 mail list, read, flags and delete; v1 error body and /health

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: v1 search and OTP

openapi.json says `q` matches "subject, body, sender". v2 keeps bodies in R2, so inbound mail to a persistent Full-token inbox also stores its visible text part, lower-cased and capped at 20,000 characters, in `search_text` (other inboxes store none). The migration (Task 14) fills it for copied mail. OTP finds a message with a code **or** a link, and a miss returns `{found: false, code: null, link: null}`.

**Files:**
- Create: `src/api/v1/otp.ts`, `test/v1-search-otp.test.ts`
- Modify: `src/api/v1/mail.ts`, `src/inbound/handler.ts`, `src/policy.ts`, `src/api/router.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/v1-search-otp.test.ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { clock } from "../src/lib/http";
import { migratedAccount, mailTo, v1 } from "./v1-helpers";

describe("GET /api/mail/search", () => {
  it("matches q against subject and sender, from against the sender's domain, and has_otp", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { subject: "Invoice 12", from: "billing@stripe.com", text: "no code here" });
    await mailTo(a.address, { subject: "Verify", from: "noreply@mail.github.com" });
    await mailTo(a.address, { subject: "Lookalike", from: "noreply@evilgithub.com" });
    const subjects = async (q: string) => (await v1("GET", `/api/mail/search?${q}`, a.token)).json.emails.map((e: any) => e.subject);
    expect(await subjects("q=invoice")).toEqual(["Invoice 12"]);
    expect(await subjects("q=stripe")).toEqual(["Invoice 12"]);
    expect(await subjects("from=github.com")).toEqual(["Verify"]);
    expect(await subjects("from=billing@stripe.com")).toEqual(["Invoice 12"]);
    expect(await subjects("has_otp=true")).toEqual(["Lookalike", "Verify"]);
    expect(await subjects("q=%25")).toEqual([]);
    expect((await v1("GET", "/api/mail/search?q=verify", a.token)).json.count).toBe(1);
  });

  it("matches q against the visible body text too, and clamps limit to 100", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { subject: "Plain", text: "Your parcel ZX-4471 has shipped" });
    await mailTo(a.address, { subject: "Other", text: "nothing to see" });
    const r = await v1("GET", "/api/mail/search?q=zx-4471&limit=100", a.token);
    expect(r.status).toBe(200);
    expect(r.json.emails.map((e: any) => e.subject)).toEqual(["Plain"]);
    // Over the maximum is clamped to 100, as a lenient v1 client expects.
    expect((await v1("GET", "/api/mail/search?q=x&limit=101", a.token)).status).toBe(200);
  });
});

// openapi.json: code and link are nullable, and present when nothing was found.
const NONE = { found: false, code: null, link: null };

describe("GET /api/mail/otp", () => {
  const real = { ...clock };
  afterEach(() => Object.assign(clock, real));

  it("returns the newest code, with from and since filters", async () => {
    const a = await migratedAccount();
    expect((await v1("GET", "/api/mail/otp", a.token)).json).toEqual(NONE);
    await mailTo(a.address, { from: "no-reply@github.com", text: "Your code is 111111" });
    await mailTo(a.address, { from: "no-reply@stripe.com", text: "Your code is 222222" });
    expect((await v1("GET", "/api/mail/otp", a.token)).json).toMatchObject({ found: true, code: "222222", from: "no-reply@stripe.com", sender_verified: true });
    expect((await v1("GET", "/api/mail/otp?from=github.com", a.token)).json).toMatchObject({ found: true, code: "111111" });
    expect((await v1("GET", "/api/mail/otp?from=gitlab.com", a.token)).json).toEqual(NONE);
    expect((await v1("GET", "/api/mail/otp?since=2999-01-01T00:00:00Z", a.token)).json).toEqual(NONE);
    expect((await v1("GET", "/api/mail/otp?since=yesterday", a.token)).json.code).toBe("invalid_since");
  });

  it("finds a mail with only a link, as v1 did", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "no-reply@github.com", text: "Sign in: https://github.com/login/magic?t=abc" });
    const r = (await v1("GET", "/api/mail/otp", a.token)).json;
    expect(r).toMatchObject({ found: true, code: null });
    expect(r.link).toMatch(/^https:\/\/github\.com\/login\/magic/);
  });

  it("waits up to `timeout` ms, at most 30 s, for a code to arrive", async () => {
    const a = await migratedAccount();
    let now = 0;
    let arrives = true;
    const sleeps: number[] = [];
    clock.now = () => now;
    clock.sleep = async (ms) => {
      sleeps.push(ms);
      now += ms;
      if (now === 3000 && arrives) await mailTo(a.address, { text: "Your code is 333333" });
    };
    expect((await v1("GET", "/api/mail/otp?timeout=10000", a.token)).json).toMatchObject({ found: true, code: "333333" });
    expect(sleeps).toEqual([1000, 1000, 1000]);
    sleeps.length = 0;
    now = 0;
    arrives = false;
    await env.DB.prepare("DELETE FROM extractions").run();
    expect((await v1("GET", "/api/mail/otp?timeout=999999", a.token)).json).toEqual(NONE);
    expect(sleeps.reduce((x, y) => x + y, 0)).toBe(30_000);
  });
});
```

Run: `npx vitest run test/v1-search-otp.test.ts`
Expected: FAIL: `/api/mail/otp` and `/api/mail/search` reach `GET /api/mail/:id`, which answers `404 not_found`.

- [ ] **Step 2: Store search text for v1 mailboxes**

In `src/inbound/handler.ts`:

```diff
@@ interface Summary
   references: string | null;
+  // What a reader sees of the body, lower-cased and capped: kept only for persistent Full-token inboxes,
+  // whose v1 search matches bodies.
+  searchText: string;
@@ const unparsed = (): Summary => ({
   references: null,
+  searchText: "",
@@
+const SEARCH_TEXT_CHARS = 20_000;
+
 async function summarize(
@@
     references: truncate(parsed.references, MAX_HEADER_CHARS),
+    searchText: failed ? "" : clean.text.slice(0, SEARCH_TEXT_CHARS).toLowerCase(),
@@ async function store(  (after the link extractions, before the purge-queue statement)
+    // Only a persistent Full-token inbox (a v1 mailbox) keeps searchable text.
+    db
+      .prepare("INSERT INTO search_text (message_id, body) SELECT ?1, ?2 FROM inboxes WHERE id = ?3 AND keep = 1 AND assigned_token IS NOT NULL AND ?2 != ''")
+      .bind(m.id, s.searchText, m.inboxId),
```

`purge` and `purgeMessages` (Task 5) already delete `search_text` rows.

- [ ] **Step 3: Implement search**

Append to `src/api/v1/mail.ts`:

```ts
// `from` matches the sender's domain and its subdomains, or a whole address when it has an @. The sender is
// not checked: this is the Full profile. Each result says whether its sender was verified.
// SQL for messages m, binding ?A (address or null) and ?B (LIKE-escaped domain or null).
export function fromFilter(raw: string | undefined): { sql: (a: number, b: number) => string; binds: [string | null, string | null] } {
  const f = raw?.trim().toLowerCase() ?? "";
  const address = f.includes("@") ? f : null;
  const domain = f && !address ? f.replace(/[!%_]/g, "!$&") : null;
  return {
    sql: (a, b) =>
      `(?${a} IS NULL OR lower(m.from_address) = ?${a}) AND ` +
      `(?${b} IS NULL OR lower(m.from_address) LIKE '%@' || ?${b} ESCAPE '!' OR lower(m.from_address) LIKE '%.' || ?${b} ESCAPE '!')`,
    binds: [address, domain],
  };
}

const HAS_CODE = "EXISTS (SELECT 1 FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL)";

export async function searchMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 20, 1, 100);
  const q = c.req.query("q")?.trim().toLowerCase() ?? "";
  const hasOtp = truthy(c.req.query("has_otp"));
  const from = fromFilter(c.req.query("from"));
  // Subject, sender and body (search_text: what a reader sees, capped at 20,000 characters).
  const rows = await c.env.DB
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE m.inbox_id = ?1 ` +
        "AND (?2 = '' OR instr(lower(coalesce(m.subject, '')), ?2) > 0 OR instr(lower(coalesce(m.from_address, '')), ?2) > 0 OR instr(lower(coalesce(m.from_name, '')), ?2) > 0 " +
        "OR EXISTS (SELECT 1 FROM search_text st WHERE st.message_id = m.id AND instr(st.body, ?2) > 0)) " +
        `AND (?3 = 0 OR ${HAS_CODE}) AND ${from.sql(4, 5)} ` +
        "ORDER BY m.received_at DESC, m.rowid DESC LIMIT ?6",
    )
    .bind(box.inboxId, q, hasOtp ? 1 : 0, ...from.binds, limit)
    .all<SummaryRow>();
  return c.json({ count: rows.results.length, emails: rows.results.map((m) => v1Summary(m, box.ttlDays)) });
}
```

- [ ] **Step 4: Implement OTP**

```ts
// src/api/v1/otp.ts
// GET /api/mail/otp: the newest code or verification link in the mailbox, waiting up to `timeout` ms (at most
// 30 s) for one. Shape: v1's openapi.json (code and link nullable), plus sender_verified.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { clock } from "../../lib/http";
import { fromFilter } from "./mail";
import { SUMMARY_COLUMNS, intParam, mailboxOf, type SummaryRow } from "./mailbox";

export const MAX_OTP_WAIT_MS = 30_000;

export async function getOtp(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const waitMs = intParam(c.req.query("timeout"), 0, 0, MAX_OTP_WAIT_MS);
  const sinceRaw = c.req.query("since");
  const since = sinceRaw === undefined || sinceRaw === "" ? null : Date.parse(sinceRaw);
  if (since !== null && Number.isNaN(since)) throw new ApiError(400, "invalid_since", "`since` must be an ISO 8601 time.", "Send since=2026-01-01T00:00:00Z or leave it out.");
  const from = fromFilter(c.req.query("from"));
  const stmt = c.env.DB
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE m.inbox_id = ?1 AND (?2 IS NULL OR m.received_at > ?2) AND ${from.sql(3, 4)} ` +
        "AND EXISTS (SELECT 1 FROM extractions e WHERE e.message_id = m.id AND e.kind IN ('code', 'link') AND e.ignored_reason IS NULL) " +
        "ORDER BY m.received_at DESC, m.rowid DESC LIMIT 1",
    )
    .bind(box.inboxId, since === null ? null : new Date(since).toISOString(), ...from.binds);
  const deadline = clock.now() + waitMs;
  for (;;) {
    const m = await stmt.first<SummaryRow>();
    if (m) {
      c.set("auditDetail", { email_id: m.id });
      return c.json({
        found: true,
        code: m.otp_code,
        from: m.from_address,
        subject: m.subject,
        email_id: m.id,
        received_at: m.received_at,
        link: m.otp_link,
        sender_verified: m.sender_verified === 1,
      });
    }
    const now = clock.now();
    if (now >= deadline) return c.json({ found: false, code: null, link: null });
    await clock.sleep(Math.min(1000, deadline - now));
  }
}
```

- [ ] **Step 5: Routes**

`ROUTES`, before `"GET /api/mail/:id"`: `"GET /api/mail/otp": FULL,` and `"GET /api/mail/search": FULL,`. Router, right after `GET /api/mail`:

```ts
register(app, "GET /api/mail/otp", getOtp);
register(app, "GET /api/mail/search", searchMail);
```

- [ ] **Step 6: Run the tests**

Run: `npx vitest run test/v1-search-otp.test.ts test/v1-mail.test.ts test/inbound.test.ts test/policy-matrix.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/api/v1/mail.ts src/api/v1/otp.ts src/inbound/handler.ts src/policy.ts src/api/router.ts test/v1-search-otp.test.ts
git commit -m "feat: v1 search with body text, OTP long poll

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Minimal Outbound: send and sent

Sends go out through Resend from the token's own address. The order of checks: kill switch (`503 sending_disabled`), mailer configured (503), suspension (403), validation (`to`, `subject`, `body_text` required, as in openapi.json; a reply may leave `to` and `subject` out, and the default recipient is lowercased like an explicit one), burst (5 a minute), then one `INSERT` that reserves the send only if the token's quota, the owner's cap and the server's cap all have room (`429 send_quota_exceeded` with `daily_limit`, or `429 send_capacity_reached`). A failed send releases its reservation (status `failed` does not count). Every outcome is counted in `v1_send`. Success is `201 {ok, id, message_id}`.

**Files:**
- Create: `src/api/v1/send.ts`, `test/v1-send.test.ts`
- Modify: `src/mailer.ts`, `src/policy.ts`, `src/api/router.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/v1-send.test.ts
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { memoryMailer, memoryOutbox } from "../src/mailer";
import { migratedAccount, mailTo, onlyEmailId, v1 } from "./v1-helpers";

beforeEach(() => {
  memoryOutbox.length = 0;
  memoryMailer.failNext = false;
});

const send = (token: string, body: object) => v1("POST", "/api/mail/send", token, body);
const hello = { to: "user@example.com", subject: "Hello", body_text: "Hi there!" };
// The burst limit is per minute: moving earlier sends back frees it without waiting.
const clearBurst = () => env.DB.prepare("DELETE FROM rate_events WHERE key LIKE 'send-burst:%'").run();

describe("POST /api/mail/send", () => {
  it("sends from the token's own address and returns v1's shape", async () => {
    const a = await migratedAccount();
    const r = await send(a.token, { ...hello, body_html: "<p>Hi there!</p>" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ ok: true });
    expect(r.json.id).toMatch(/^snt_[a-z2-7]{16}$/);
    expect(r.json.message_id).toBe(`<${r.json.id}@shellmail.test>`);
    expect(memoryOutbox).toEqual([
      { from: a.address, to: "user@example.com", subject: "Hello", text: "Hi there!", html: "<p>Hi there!</p>", headers: { "Message-ID": r.json.message_id } },
    ]);
    const row = await env.DB.prepare("SELECT status, provider_id FROM sent_messages WHERE id = ?").bind(r.json.id).first();
    expect(row).toEqual({ status: "sent", provider_id: "mem_1" });
  });

  it("threads a reply: defaults to and subject, sets In-Reply-To", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "person@example.org", subject: "Question" });
    const id = await onlyEmailId();
    const original = await env.DB.prepare("SELECT message_id_header, thread_id FROM messages WHERE id = ?").bind(id).first<{ message_id_header: string; thread_id: string }>();
    const r = await send(a.token, { body_text: "Answer", reply_to_id: id });
    expect(r.status).toBe(201);
    expect(memoryOutbox[0]).toMatchObject({ to: "person@example.org", subject: "Re: Question", headers: { "In-Reply-To": original!.message_id_header, References: original!.message_id_header } });
    const sent = await env.DB.prepare("SELECT thread_id, reply_to_email FROM sent_messages").first();
    expect(sent).toEqual({ thread_id: original!.thread_id, reply_to_email: id });
  });

  it("builds References from the parent's chain, and never copies a malformed id into a header", async () => {
    const a = await migratedAccount();
    await mailTo(a.address, { from: "Person@Example.ORG", subject: "Question" });
    const id = await onlyEmailId();
    await env.DB.prepare("UPDATE messages SET message_id_header = '<p3@example.org>', in_reply_to = '<p2@example.org>', references_header = '<p1@example.org> <p2@example.org>' WHERE id = ?").bind(id).run();
    await send(a.token, { body_text: "Answer", reply_to_id: id });
    // The default recipient is lowercased like an explicit one.
    expect(memoryOutbox[0]).toMatchObject({ to: "person@example.org", headers: { "In-Reply-To": "<p3@example.org>", References: "<p1@example.org> <p2@example.org> <p3@example.org>" } });
    memoryOutbox.length = 0;
    await clearBurst();
    await env.DB.prepare("UPDATE messages SET message_id_header = '<bad id>\r\nBcc: x@y.z', references_header = 'garbage <ok@example.org>' WHERE id = ?").bind(id).run();
    await send(a.token, { body_text: "Answer", reply_to_id: id });
    const headers = memoryOutbox[0]!.headers ?? {};
    expect(headers["In-Reply-To"]).toBeUndefined();
    expect(JSON.stringify(headers)).not.toMatch(/bad id|Bcc/);
  });

  it("stops at the owner's and the server's daily caps, and at the kill switch", async () => {
    const a = await migratedAccount({ plan: "reef" });
    const as = (extra: object) => v1("POST", "/api/mail/send", a.token, hello, extra);
    expect((await as({ SEND_OWNER_DAILY_CAP: "1" })).status).toBe(201);
    await clearBurst();
    expect((await as({ SEND_OWNER_DAILY_CAP: "1" })).json.code).toBe("send_capacity_reached");
    expect((await as({ SEND_GLOBAL_DAILY_CAP: "1" })).json.code).toBe("send_capacity_reached");
    const off = await as({ SEND_DISABLED: "on" });
    expect([off.status, off.json.code]).toEqual([503, "sending_disabled"]);
    expect(memoryOutbox).toHaveLength(1);
  });

  it("validates the request", async () => {
    const a = await migratedAccount();
    expect((await send(a.token, { ...hello, to: "a@b.com, c@d.com" })).json.field).toBe("to");
    expect((await send(a.token, { ...hello, subject: "x\r\nBcc: evil@x.com" })).json.field).toBe("subject");
    expect((await send(a.token, { to: "user@example.com", subject: "s" })).json.field).toBe("body_text");
    expect((await send(a.token, { ...hello, body_text: "x".repeat(300 * 1024) })).json.code).toBe("too_large");
    expect((await send(a.token, { ...hello, reply_to_id: "em_aaaaaaaaaaaaaaaa" })).status).toBe(404);
    expect(memoryOutbox).toEqual([]);
  });

  it("enforces the plan's daily quota, not counting failed sends", async () => {
    const a = await migratedAccount({ plan: "free" });
    memoryMailer.failNext = true;
    expect((await send(a.token, hello)).status).toBe(502);
    for (let i = 0; i < 10; i++) {
      if (i % 5 === 0) await clearBurst();
      expect((await send(a.token, hello)).status, `send ${i}`).toBe(201);
    }
    await clearBurst();
    const r = await send(a.token, hello);
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ code: "send_quota_exceeded", daily_limit: 10 });
    // A day later the quota is free again.
    await env.DB.prepare("UPDATE sent_messages SET created_at = '2000-01-01T00:00:00.000Z'").run();
    expect((await send(a.token, hello)).status).toBe(201);
  });

  it("limits bursts to 5 a minute", async () => {
    const a = await migratedAccount({ plan: "reef" });
    for (let i = 0; i < 5; i++) expect((await send(a.token, hello)).status).toBe(201);
    expect((await send(a.token, hello)).json.code).toBe("rate_limited");
  });

  it("refuses a suspended token, and a token with no quota", async () => {
    const a = await migratedAccount();
    await env.DB.prepare("UPDATE tokens SET send_suspended_at = '2026-12-01T00:00:00.000Z'").run();
    expect((await send(a.token, hello)).json.code).toBe("send_suspended");
    await env.DB.prepare("UPDATE tokens SET send_suspended_at = NULL, send_quota_daily = NULL").run();
    expect((await send(a.token, hello)).json.code).toBe("send_quota_exceeded");
  });

  it("writes the recipient's domain, never the address or content, to the audit log", async () => {
    const a = await migratedAccount();
    await send(a.token, hello);
    const row = await env.DB.prepare("SELECT target, detail_json FROM audit_log WHERE action = 'POST /api/mail/send'").first<{ target: string; detail_json: string }>();
    expect(JSON.parse(row!.detail_json)).toEqual({ to_domain: "example.com", reply: false });
    expect(JSON.stringify(row)).not.toMatch(/user@|Hello|Hi there/);
  });
});

describe("GET /api/mail/sent", () => {
  it("lists sent mail newest first with v1's shape", async () => {
    const a = await migratedAccount();
    await send(a.token, { ...hello, subject: "one" });
    await send(a.token, { ...hello, subject: "two" });
    const r = await v1("GET", "/api/mail/sent?limit=1", a.token);
    expect(r.json).toMatchObject({ address: a.address, sent_count: 2 });
    expect(r.json.emails).toHaveLength(1);
    expect(r.json.emails[0]).toMatchObject({ to_addr: "user@example.com", subject: "two", body_text: "Hi there!", status: "sent" });
  });
});

describe("metrics", () => {
  it("counts send outcomes and failed token auth by prefix only", async () => {
    const { captureMetrics } = await import("./metrics-helpers");
    const m = captureMetrics();
    const a = await migratedAccount();
    await send(a.token, hello);
    await v1("POST", "/api/mail/send", a.token, hello, { SEND_DISABLED: "on" });
    await v1("GET", "/api/mail", "sm_not_a_real_token_000000000000");
    expect(m.of("v1_send")).toEqual([["sent", "false"], ["disabled", "false"]]);
    expect(m.of("token_auth_failed")).toEqual([["sm"]]);
    expect(JSON.stringify(m.points)).not.toMatch(/user@|sm_not|Hello/);
    (await import("vitest")).vi.restoreAllMocks();
  });
});
```

Run: `npx vitest run test/v1-send.test.ts`
Expected: FAIL, `memoryMailer` not exported, 404 on `/api/mail/send`.

- [ ] **Step 2: Extend the mailer**

The network-failure branch reports the error's name only (`mail_send_failed`), never the message, which can contain addresses.

```diff
diff --git a/src/mailer.ts b/src/mailer.ts
--- a/src/mailer.ts
+++ b/src/mailer.ts
@@ -6,19 +6,34 @@ import { report } from "./sentry";
 export interface OutgoingMail {
   to: string;
   subject: string;
-  text: string;
+  text?: string;
+  html?: string;
+  // Defaults to the service sender (MAIL_FROM, else noreply@DOMAIN). Outbound sets the token's own address.
+  from?: string;
+  headers?: Record<string, string>;
 }
 
-// Test-only sink, used when MAILER_MODE is "memory".
-export const memoryOutbox: OutgoingMail[] = [];
+// Test-only sink, used when MAILER_MODE is "memory". Set `failNext` to make the next send fail.
+export const memoryOutbox: (OutgoingMail & { text: string })[] = [];
+export const memoryMailer = { failNext: false };
 
 export interface Mailer {
-  send(mail: OutgoingMail): Promise<void>;
+  // Resolves with the provider's id for the message (null if it gave none).
+  send(mail: OutgoingMail): Promise<{ providerId: string | null }>;
 }
 
 export function getMailer(env: Env): Mailer {
   if (env.MAILER_MODE === "memory") {
-    return { async send(mail) { memoryOutbox.push(mail); } };
+    return {
+      async send(mail) {
+        if (memoryMailer.failNext) {
+          memoryMailer.failNext = false;
+          throw new ApiError(502, "mail_send_failed", "Could not send the email.", "Try again in a minute.");
+        }
+        memoryOutbox.push({ ...mail, text: mail.text ?? "" });
+        return { providerId: `mem_${memoryOutbox.length}` };
+      },
+    };
   }
   if (!env.RESEND_API_KEY) {
     console.error("mailer_misconfigured");
@@ -27,25 +42,34 @@ export function getMailer(env: Env): Mailer {
   }
   return {
     async send(mail) {
-      const failed = new ApiError(502, "mail_send_failed", "Could not send the code email.", "Try again in a minute.");
+      const failed = new ApiError(502, "mail_send_failed", "Could not send the email.", "Try again in a minute.");
       let res: Response;
       try {
         res = await fetch("https://api.resend.com/emails", {
           method: "POST",
           headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
-          body: JSON.stringify({ from: env.MAIL_FROM || `ShellMail <noreply@${env.DOMAIN}>`, to: [mail.to], subject: mail.subject, text: mail.text }),
+          body: JSON.stringify({
+            from: mail.from ?? (env.MAIL_FROM || `ShellMail <noreply@${env.DOMAIN}>`),
+            to: [mail.to],
+            subject: mail.subject,
+            ...(mail.text !== undefined && { text: mail.text }),
+            ...(mail.html !== undefined && { html: mail.html }),
+            ...(mail.headers && { headers: mail.headers }),
+          }),
         });
       } catch (err) {
-        console.error("mail_send_failed", "network", String(err));
+        console.error("mail_send_failed", "network", err instanceof Error ? err.name : typeof err);
         report.message("mail_send_failed");
         throw failed;
       }
       if (!res.ok) {
-        // Status only: the response body and our request can both carry the code or address.
+        // Status only: the response body and our request can both carry the code, address or content.
         console.error("mail_send_failed", res.status);
         report.message("mail_send_failed");
         throw failed;
       }
+      const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
+      return { providerId: typeof body?.id === "string" ? body.id : null };
     },
   };
 }
```

- [ ] **Step 3: Implement**

```ts
// src/api/v1/send.ts
// POST /api/mail/send and GET /api/mail/sent, through Outbound.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { domainOf } from "../../lib/domains";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { checkRate } from "../../lib/ratelimit";
import { newId } from "../../lib/crypto";
import { nowIso } from "../../lib/time";
import { replyHeaders, threadIdOf } from "../../lib/threads";
import { getMailer } from "../../mailer";
import { track } from "../../metrics";
import { MAX_SEND_BYTES, SEND_BURST_PER_MINUTE, globalSendCap, ownerSendCap, reserveSend, sendDisabled } from "../../outbound";
import { intParam, loadSummary, mailboxOf } from "./mailbox";

const RECIPIENT = /^[^\s@,;<>"()\[\]\\]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/;
const bad = (field: string, why: string, next: string) => new ApiError(400, "invalid_field", `${field}: ${why}`, next, { field });

function text(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw bad(field, "must be a string", `Send ${field} as a string.`);
  return v;
}

// Outcomes counted in metrics (v1_send). Validation refusals are not counted.
type SendResult = "sent" | "failed" | "quota" | "owner_cap" | "global_cap" | "burst" | "suspended" | "disabled";

export async function sendMail(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const count = (result: SendResult, reply: boolean) => track(c.env, "v1_send", { result, reply });
  if (sendDisabled(c.env)) {
    count("disabled", false);
    throw new ApiError(503, "sending_disabled", "Sending is turned off on this server for now.", "Try again later.");
  }
  const mailer = getMailer(c.env); // fails fast (503) when sending is not configured
  const token = (await c.env.DB.prepare("SELECT send_quota_daily, send_suspended_at FROM tokens WHERE id = ?").bind(box.tokenId).first<{ send_quota_daily: number | null; send_suspended_at: string | null }>())!;
  if (token.send_suspended_at) {
    count("suspended", false);
    throw new ApiError(403, "send_suspended", "Sending is suspended for this address after repeated bounces or complaints.", "Ask the operator of this ShellMail server to review it.");
  }
  const body = await readBody(c);
  const replyToId = text(body.reply_to_id, "reply_to_id");
  const original = replyToId ? await loadSummary(c, box, replyToId) : null;
  const reply = original !== null;

  const to = (text(body.to, "to") ?? original?.from_address ?? null)?.trim().toLowerCase() ?? null;
  if (!to || !RECIPIENT.test(to)) throw bad("to", "must be one email address", 'Send {"to": "user@example.com", ...}.');
  const subject = text(body.subject, "subject") ?? (original ? `Re: ${(original.subject ?? "").replace(/^re:\s*/i, "")}` : null);
  if (!subject || /[\r\n]/.test(subject) || subject.length > 998) throw bad("subject", "must be one line of at most 998 characters", "Send a subject.");
  // v1's openapi.json: to, subject and body_text are required; body_html is optional.
  const bodyText = text(body.body_text, "body_text");
  const bodyHtml = text(body.body_html, "body_html");
  if (bodyText === null) throw bad("body_text", "is required", 'Send {"body_text": "..."}; body_html is optional.');
  if (new TextEncoder().encode(bodyText + (bodyHtml ?? "") + subject).byteLength > MAX_SEND_BYTES) {
    throw new ApiError(413, "too_large", `The email is larger than ${MAX_SEND_BYTES / 1024} KB.`, "Send a shorter email.");
  }

  try {
    await checkRate(c.env.DB, `send-burst:${box.tokenId}`, SEND_BURST_PER_MINUTE, 60_000);
  } catch (error) {
    count("burst", reply);
    throw error;
  }
  const id = newId("snt");
  const messageId = `<${id}@${c.env.DOMAIN}>`;
  const { inReplyTo, references } = original
    ? replyHeaders({ messageId: original.message_id_header, inReplyTo: original.in_reply_to, references: original.references_header })
    : { inReplyTo: null, references: null };
  const threadId = original?.thread_id ?? (await threadIdOf({ messageId }, id));
  const quota = token.send_quota_daily ?? 0;
  const refused = await reserveSend(
    c.env.DB,
    { id, tokenId: box.tokenId, ownerId: box.ownerId, inboxId: box.inboxId, to, subject, text: bodyText, html: bodyHtml, messageId, inReplyTo, replyToEmail: original?.id ?? null, threadId, now: nowIso() },
    { quota, ownerCap: ownerSendCap(c.env), globalCap: globalSendCap(c.env) },
  );
  if (refused) {
    count(refused, reply);
    if (refused === "quota") {
      throw new ApiError(429, "send_quota_exceeded", `This address may send ${quota} emails per 24 hours.`, "Wait until earlier sends are more than 24 hours old.", { daily_limit: quota });
    }
    throw new ApiError(429, "send_capacity_reached", "This server has sent as much mail as it can for now.", "Try again in a few hours.");
  }
  try {
    const { providerId } = await mailer.send({
      from: box.address,
      to,
      subject,
      text: bodyText,
      ...(bodyHtml !== null && { html: bodyHtml }),
      headers: { "Message-ID": messageId, ...(inReplyTo && { "In-Reply-To": inReplyTo }), ...(references && { References: references }) },
    });
    await c.env.DB.prepare("UPDATE sent_messages SET status = 'sent', provider_id = ? WHERE id = ?").bind(providerId, id).run();
  } catch (error) {
    // A failed send does not count against the quota.
    await c.env.DB.prepare("UPDATE sent_messages SET status = 'failed' WHERE id = ?").bind(id).run();
    count("failed", reply);
    throw error;
  }
  count("sent", reply);
  c.set("auditTarget", id);
  c.set("auditDetail", { to_domain: domainOf(to), reply });
  // 201, as in v1's openapi.json.
  return c.json({ ok: true, id, message_id: messageId }, 201);
}

export const SENT_COLUMNS = "id, to_address, subject, body_text, body_html, message_id_header, in_reply_to, reply_to_email, thread_id, status, created_at";

export interface SentRow {
  id: string;
  to_address: string;
  subject: string;
  body_text: string | null;
  body_html: string | null;
  message_id_header: string;
  in_reply_to: string | null;
  reply_to_email: string | null;
  thread_id: string | null;
  status: string;
  created_at: string;
}

export const sentView = (s: SentRow) => ({
  id: s.id,
  to_addr: s.to_address,
  subject: s.subject,
  body_text: s.body_text,
  body_html: s.body_html,
  // v1's SentEmailSummary calls the send time received_at; sent_at is the same time.
  received_at: s.created_at,
  sent_at: s.created_at,
  message_id: s.message_id_header,
  reply_to_id: s.reply_to_email,
  thread_id: s.thread_id,
  status: s.status,
});

export async function listSent(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 50, 1, 100);
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const [rows, total] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT ${SENT_COLUMNS} FROM sent_messages WHERE inbox_id = ? AND status != 'failed' ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`).bind(box.inboxId, limit, offset),
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM sent_messages WHERE inbox_id = ? AND status != 'failed'").bind(box.inboxId),
  ]);
  return c.json({ address: box.address, sent_count: (total!.results[0] as { n: number }).n, emails: (rows!.results as SentRow[]).map(sentView) });
}
```

- [ ] **Step 4: Routes**

`ROUTES`, before `"GET /api/mail/:id"`: `"GET /api/mail/sent": FULL,` and `"POST /api/mail/send": FULL,`. Router, after `GET /api/mail/search`:

```ts
register(app, "GET /api/mail/sent", listSent);
register(app, "POST /api/mail/send", sendMail);
```

- [ ] **Step 5: Run the tests**

Run: `npx vitest run test/v1-send.test.ts test/owners.test.ts test/policy-matrix.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/mailer.ts src/api/v1/send.ts src/policy.ts src/api/router.ts test/v1-send.test.ts
git commit -m "feat: v1 send and sent with plan quotas, owner and server caps, kill switch

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: v1 threads

Shapes from openapi.json: a ThreadSummary carries `unread_count` and a `last_message` with `direction` `inbound` or `outbound`; a Thread's messages carry bodies, `to_addr` and `is_read`. Sent replies are part of their thread. A conversation that spans the cutover stays one thread: copied mail gets its thread id from v1's own `Message-ID` and `In-Reply-To` (Task 14), the same function inbound mail uses.

**Files:**
- Create: `src/api/v1/threads.ts`, `test/v1-threads.test.ts`
- Modify: `src/policy.ts`, `src/api/router.ts`, `test/policy-matrix.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/v1-threads.test.ts
import { describe, expect, it } from "vitest";
import { deliver, pass } from "./helpers";
import { migratedAccount, onlyEmailId, v1 } from "./v1-helpers";

describe("GET /api/mail/threads", () => {
  it("groups received and sent mail into conversations", async () => {
    const a = await migratedAccount();
    const mail = (subject: string, headers: string[] = []) =>
      deliver({ from: "p@example.org", to: a.address, subject, text: "hi", auth: pass("example.org"), extraHeaders: headers });
    await mail("Plans");
    const first = await onlyEmailId();
    await v1("POST", "/api/mail/send", a.token, { body_text: "reply", reply_to_id: first });
    await mail("Other");
    const list = await v1("GET", "/api/mail/threads", a.token);
    expect(list.json.count).toBe(2);
    const plans = list.json.threads.find((t: any) => t.subject === "Plans");
    // openapi.json ThreadSummary.
    expect(plans).toMatchObject({ message_count: 2, unread_count: 1, last_message_at: expect.any(String) });
    expect(plans.last_message).toMatchObject({ id: expect.stringMatching(/^snt_/), from_addr: a.address, to_addr: "p@example.org", direction: "outbound" });
    const thread = await v1("GET", `/api/mail/threads/${plans.thread_id}`, a.token);
    expect(thread.json).toMatchObject({ thread_id: plans.thread_id, subject: "Plans", message_count: 2 });
    expect(thread.json.messages.map((m: any) => m.direction)).toEqual(["inbound", "outbound"]);
    expect(thread.json.messages[0]).toMatchObject({ from_addr: "p@example.org", to_addr: a.address, subject: "Plans", body_text: expect.stringMatching(/^hi\s*$/), is_read: false, received_at: expect.any(String) });
    expect(thread.json.messages[1]).toMatchObject({ from_addr: a.address, to_addr: "p@example.org", body_text: "reply", is_read: true });
    expect((await v1("GET", "/api/mail/threads/th_aaaaaaaaaaaaaaaa", a.token)).status).toBe(404);
  });
});
```

Run: `npx vitest run test/v1-threads.test.ts`
Expected: FAIL: `/api/mail/threads` reaches `GET /api/mail/:id` (404).

- [ ] **Step 2: Implement**

```ts
// src/api/v1/threads.ts
// Conversations: received and sent mail grouped by thread id (see src/lib/threads.ts). Shapes: v1's
// openapi.json (ThreadSummary, Thread), direction "inbound" or "outbound".
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { ApiError } from "../../lib/errors";
import { THREAD_ID } from "../../lib/threads";
import { SUMMARY_COLUMNS, intParam, loadBody, mailboxOf, type SummaryRow } from "./mailbox";
import { SENT_COLUMNS, type SentRow } from "./send";

// Every message of the mailbox with a thread, received and sent. Binds: inbox.
const CONVERSATION =
  "WITH u AS (SELECT thread_id, id, received_at AS ts, subject, from_address AS from_addr, from_name, (SELECT address FROM inboxes WHERE id = ?1) AS to_addr, 'inbound' AS direction, " +
  "(read_at IS NULL) AS unread, rowid AS seq FROM messages WHERE inbox_id = ?1 AND thread_id IS NOT NULL " +
  "UNION ALL SELECT thread_id, id, created_at, subject, (SELECT address FROM inboxes WHERE id = ?1), NULL, to_address, 'outbound', 0, rowid FROM sent_messages " +
  "WHERE inbox_id = ?1 AND thread_id IS NOT NULL AND status != 'failed') ";

interface ThreadRow {
  thread_id: string;
  message_count: number;
  unread_count: number;
  last_message_at: string;
  subject: string | null;
  last_id: string;
}

export async function listThreads(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const limit = intParam(c.req.query("limit"), 20, 1, 100);
  const offset = intParam(c.req.query("offset"), 0, 0, 100_000);
  const [rows, total] = await c.env.DB.batch([
    c.env.DB
      .prepare(
        CONVERSATION +
          "SELECT thread_id, COUNT(*) AS message_count, SUM(unread) AS unread_count, MAX(ts) AS last_message_at, " +
          "(SELECT u2.subject FROM u u2 WHERE u2.thread_id = u.thread_id ORDER BY u2.ts, u2.seq LIMIT 1) AS subject, " +
          "(SELECT u3.id FROM u u3 WHERE u3.thread_id = u.thread_id ORDER BY u3.ts DESC, u3.seq DESC LIMIT 1) AS last_id " +
          "FROM u GROUP BY thread_id ORDER BY last_message_at DESC LIMIT ?2 OFFSET ?3",
      )
      .bind(box.inboxId, limit, offset),
    c.env.DB.prepare(CONVERSATION + "SELECT COUNT(DISTINCT thread_id) AS n FROM u").bind(box.inboxId),
  ]);
  const threads = rows!.results as unknown as ThreadRow[];
  const ids = JSON.stringify(threads.map((t) => t.last_id));
  const last = threads.length
    ? ((
        await c.env.DB.prepare(CONVERSATION + "SELECT id, from_addr, from_name, to_addr, direction, ts AS received_at FROM u WHERE id IN (SELECT value FROM json_each(?2))").bind(box.inboxId, ids).all()
      ).results as { id: string }[])
    : [];
  const byId = new Map(last.map((m) => [m.id, m]));
  return c.json({
    threads: threads.map(({ last_id, ...t }) => ({ ...t, last_message: byId.get(last_id) ?? null })),
    count: (total!.results[0] as { n: number }).n,
  });
}

export async function getThread(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const id = c.req.param("id")!;
  const notFound = new ApiError(404, "not_found", "No thread with that id in this mailbox.", "List threads with GET /api/mail/threads.");
  if (!THREAD_ID.test(id)) throw notFound;
  const [received, sent] = await c.env.DB.batch([
    c.env.DB
      .prepare(`SELECT ${SUMMARY_COLUMNS}, m.r2_key, m.body_retained, m.message_id_header, m.rowid AS seq FROM messages m WHERE m.inbox_id = ? AND m.thread_id = ?`)
      .bind(box.inboxId, id),
    c.env.DB.prepare(`SELECT ${SENT_COLUMNS}, rowid AS seq FROM sent_messages WHERE inbox_id = ? AND thread_id = ? AND status != 'failed'`).bind(box.inboxId, id),
  ]);
  type Received = SummaryRow & { r2_key: string | null; body_retained: number; message_id_header: string | null; seq: number };
  const inbound = await Promise.all(
    (received!.results as Received[]).map(async (m) => {
      const body = await loadBody(c, m);
      return {
        at: m.received_at,
        seq: m.seq,
        id: m.id,
        from_addr: m.from_address,
        from_name: m.from_name,
        to_addr: box.address,
        subject: m.subject ?? body?.subject ?? null,
        body_text: body?.text ?? null,
        body_html: body?.html ?? null,
        direction: "inbound" as const,
        received_at: m.received_at,
        is_read: m.read_at !== null,
        message_id: m.message_id_header,
        sender_verified: m.sender_verified === 1,
      };
    }),
  );
  const outbound = (sent!.results as (SentRow & { seq: number })[]).map((s) => ({
    at: s.created_at,
    seq: s.seq,
    id: s.id,
    from_addr: box.address,
    from_name: null,
    to_addr: s.to_address,
    subject: s.subject,
    body_text: s.body_text,
    body_html: s.body_html,
    direction: "outbound" as const,
    received_at: s.created_at,
    is_read: true,
    message_id: s.message_id_header,
  }));
  const messages = [...inbound, ...outbound].sort((a, b) => a.at.localeCompare(b.at) || Number(a.direction === "outbound") - Number(b.direction === "outbound") || a.seq - b.seq);
  if (!messages.length) throw notFound;
  const subject = messages.find((m) => m.subject)?.subject ?? null;
  return c.json({ thread_id: id, subject, messages: messages.map(({ at: _at, seq: _seq, ...m }) => m), message_count: messages.length });
}
```

- [ ] **Step 3: Routes**

`ROUTES`, after `"GET /api/mail/sent"`: `"GET /api/mail/threads": FULL,` and `"GET /api/mail/threads/:id": FULL,`. Router, after `GET /api/mail/sent`:

```ts
register(app, "GET /api/mail/threads", listThreads);
register(app, "GET /api/mail/threads/:id", getThread);
```

Policy matrix `ids`: `"/api/mail/threads/:id": "th_aaaaaaaaaaaaaaaa",`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run test/v1-threads.test.ts test/policy-matrix.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/api/v1/threads.ts src/policy.ts src/api/router.ts test/v1-threads.test.ts test/policy-matrix.test.ts
git commit -m "feat: v1 threads in openapi.json's shapes, sent replies included

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Bounces and complaints

Resend reports bounces and complaints by a Svix-signed webhook. Without `RESEND_WEBHOOK_SECRET` the endpoint does not exist (404), so tests and an unconfigured deploy expose nothing. The secret is set by the owner (Task 22 and the runbook). The body is capped at 64 KB (Content-Length and a streamed read, `413`). Only hard bounces (`bounce.type` `Permanent`, or no type) and complaints count toward suspension; a soft bounce is recorded as `bounced_soft`. Each event is counted in `provider_event`.

**Files:**
- Create: `src/api/provider-events.ts`, `test/provider-events.test.ts`
- Modify: `src/policy.ts`, `src/api/router.ts`, `test/policy-matrix.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/provider-events.test.ts
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { hmacSha256 } from "../src/lib/crypto";
import { verifySvix } from "../src/api/provider-events";
import { captureMetrics } from "./metrics-helpers";
import { migratedAccount, v1 } from "./v1-helpers";

afterEach(() => vi.restoreAllMocks());

const SECRET = `whsec_${btoa("test-signing-key-0123456789")}`;
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function signed(body: string, ts = Math.floor(Date.now() / 1000)) {
  const key = Uint8Array.from(atob(SECRET.slice(6)), (c) => c.charCodeAt(0));
  const sig = b64(await hmacSha256(key, `msg_1.${ts}.${body}`));
  return { "svix-id": "msg_1", "svix-timestamp": String(ts), "svix-signature": `v1,${sig}` };
}

async function post(body: string, headers: Record<string, string>, secret = SECRET) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request("https://shellmail.test/internal/resend/events", { method: "POST", headers, body }), { ...env, RESEND_WEBHOOK_SECRET: secret }, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, json: (await res.json()) as any };
}

describe("verifySvix", () => {
  it("accepts a good signature and refuses a bad, stale or missing one", async () => {
    const h = await signed("{}");
    const args = { id: h["svix-id"], timestamp: h["svix-timestamp"], signature: h["svix-signature"] };
    expect(await verifySvix(SECRET, args, "{}")).toBe(true);
    expect(await verifySvix(SECRET, args, "{ }")).toBe(false);
    expect(await verifySvix(SECRET, { ...args, signature: "v1,AAAA" }, "{}")).toBe(false);
    expect(await verifySvix(SECRET, args, "{}", Number(args.timestamp) + 600)).toBe(false);
    expect(await verifySvix(SECRET, { ...args, id: undefined }, "{}")).toBe(false);
  });
});

describe("POST /internal/resend/events", () => {
  it("is not there without a signing secret", async () => {
    expect((await post("{}", await signed("{}"), "")).status).toBe(404);
  });

  it("refuses unsigned events", async () => {
    expect((await post("{}", {})).status).toBe(401);
  });

  it("marks bounces and suspends a token after three", async () => {
    const a = await migratedAccount({ plan: "reef" });
    for (let i = 0; i < 3; i++) await v1("POST", "/api/mail/send", a.token, { to: `u${i}@example.com`, subject: "s", body_text: "b" });
    const ids = (await env.DB.prepare("SELECT provider_id FROM sent_messages ORDER BY rowid").all<{ provider_id: string }>()).results.map((r) => r.provider_id);
    for (const [i, id] of ids.entries()) {
      const body = JSON.stringify({ type: i === 2 ? "email.complained" : "email.bounced", data: { email_id: id } });
      expect((await post(body, await signed(body))).json).toEqual({ ok: true });
      const t = await env.DB.prepare("SELECT send_suspended_at FROM tokens WHERE id = ?").bind(a.tokenId).first<{ send_suspended_at: string | null }>();
      expect(t!.send_suspended_at === null, `after ${i + 1}`).toBe(i < 2);
    }
    expect((await v1("POST", "/api/mail/send", a.token, { to: "x@example.com", subject: "s", body_text: "b" })).json.code).toBe("send_suspended");
    expect((await env.DB.prepare("SELECT action FROM audit_log WHERE action = 'send.suspended'").all()).results).toHaveLength(1);
  });

  it("counts only hard bounces toward suspension, and caps the body", async () => {
    const a = await migratedAccount({ plan: "reef" });
    for (let i = 0; i < 3; i++) await v1("POST", "/api/mail/send", a.token, { to: `u${i}@example.com`, subject: "s", body_text: "b" });
    const ids = (await env.DB.prepare("SELECT provider_id FROM sent_messages ORDER BY rowid").all<{ provider_id: string }>()).results.map((r) => r.provider_id);
    const m = captureMetrics();
    for (const id of ids) {
      const body = JSON.stringify({ type: "email.bounced", data: { email_id: id, bounce: { type: "Transient" } } });
      await post(body, await signed(body));
    }
    const statuses = (await env.DB.prepare("SELECT status FROM sent_messages").all<{ status: string }>()).results.map((r) => r.status);
    expect(statuses).toEqual(["bounced_soft", "bounced_soft", "bounced_soft"]);
    expect((await env.DB.prepare("SELECT send_suspended_at FROM tokens WHERE id = ?").bind(a.tokenId).first())!.send_suspended_at).toBeNull();
    expect(m.of("provider_event")).toEqual(Array(3).fill(["bounced_soft", "false"]));
    const big = JSON.stringify({ type: "email.bounced", data: { email_id: "x", pad: "x".repeat(70 * 1024) } });
    expect((await post(big, await signed(big))).status).toBe(413);
  });

  it("ignores events it has no use for", async () => {
    const body = JSON.stringify({ type: "email.delivered", data: { email_id: "x" } });
    expect((await post(body, await signed(body))).json).toEqual({ ok: true, ignored: true });
  });
});
```

Run: `npx vitest run test/provider-events.test.ts`
Expected: FAIL, `src/api/provider-events` not found.

- [ ] **Step 2: Implement**

```ts
// src/api/provider-events.ts
// POST /internal/resend/events: delivery events from Resend, signed the Svix way. Hard bounces and complaints
// mark the sent message, and a token with SUSPEND_AFTER of them within SUSPEND_WINDOW_MS stops sending.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { audit } from "../audit";
import { hmacSha256, safeEqual } from "../lib/crypto";
import { ApiError } from "../lib/errors";
import { nowIso } from "../lib/time";
import { track } from "../metrics";
import { SUSPEND_AFTER, SUSPEND_WINDOW_MS } from "../outbound";

const TOLERANCE_S = 5 * 60;

function b64decode(s: string): Uint8Array {
  return Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
}
const b64encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

// Svix: signature = base64(HMAC-SHA256(base64-decoded secret after "whsec_", `${id}.${timestamp}.${body}`)),
// sent as space-separated "v1,<sig>" entries in svix-signature.
export async function verifySvix(secret: string, headers: { id?: string; timestamp?: string; signature?: string }, body: string, nowS = Date.now() / 1000): Promise<boolean> {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowS - Number(timestamp)) > TOLERANCE_S) return false;
  let key: Uint8Array;
  try {
    key = b64decode(secret.replace(/^whsec_/, ""));
  } catch {
    return false;
  }
  const expected = b64encode(await hmacSha256(key, `${id}.${timestamp}.${body}`));
  return signature.split(" ").some((entry) => {
    const [version, sig] = entry.split(",");
    return version === "v1" && sig !== undefined && safeEqual(sig, expected);
  });
}

const STATUS: Record<string, string> = { "email.bounced": "bounced", "email.complained": "complained" };

// Resend's events are a few KB; anything much larger is not one, and is not read into memory.
export const MAX_EVENT_BYTES = 64 * 1024;

async function boundedText(c: Context<AppEnv>): Promise<string> {
  const declared = Number(c.req.header("Content-Length") ?? "0");
  const tooLarge = new ApiError(413, "too_large", "The event is too large.", "Nothing to do.");
  if (declared > MAX_EVENT_BYTES) throw tooLarge;
  const reader = c.req.raw.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_EVENT_BYTES) {
      await reader.cancel();
      throw tooLarge;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(chunks.length === 1 ? chunks[0] : new Uint8Array(chunks.flatMap((ch) => [...ch])));
}

// Only a permanent bounce counts toward suspension. Resend marks it bounce.type "Permanent"; a transient
// (soft) bounce is recorded on the message but never suspends. An event without a type is treated as permanent.
const isHardBounce = (data: { bounce?: { type?: unknown } } | undefined) => {
  const type = data?.bounce?.type;
  return typeof type !== "string" || type.toLowerCase() === "permanent";
};

export async function resendEvents(c: Context<AppEnv>) {
  // Unconfigured: answer as if the path did not exist.
  if (!c.env.RESEND_WEBHOOK_SECRET) throw new ApiError(404, "not_found", "No such endpoint.", "See the ShellMail v2 API docs.");
  const body = await boundedText(c);
  const ok = await verifySvix(c.env.RESEND_WEBHOOK_SECRET, {
    id: c.req.header("svix-id"),
    timestamp: c.req.header("svix-timestamp"),
    signature: c.req.header("svix-signature"),
  }, body);
  if (!ok) throw new ApiError(401, "bad_signature", "The event signature did not verify.", "Check RESEND_WEBHOOK_SECRET.");
  let event: { type?: unknown; data?: { email_id?: unknown; bounce?: { type?: unknown } } };
  try {
    event = JSON.parse(body);
  } catch {
    throw new ApiError(400, "invalid_json", "The event is not JSON.", "Nothing to do.");
  }
  let status = typeof event.type === "string" ? STATUS[event.type] : undefined;
  if (status === "bounced" && !isHardBounce(event.data)) status = "bounced_soft";
  const providerId = typeof event.data?.email_id === "string" ? event.data.email_id : null;
  if (!status || !providerId) {
    track(c.env, "provider_event", { type: "ignored", suspended: false });
    return c.json({ ok: true, ignored: true });
  }

  const sent = await c.env.DB
    .prepare("UPDATE sent_messages SET status = ? WHERE provider_id = ? RETURNING token_id")
    .bind(status, providerId)
    .first<{ token_id: string }>();
  if (!sent) {
    track(c.env, "provider_event", { type: "ignored", suspended: false });
    return c.json({ ok: true, ignored: true });
  }
  const since = new Date(Date.now() - SUSPEND_WINDOW_MS).toISOString();
  const suspended = await c.env.DB
    .prepare(
      "UPDATE tokens SET send_suspended_at = ?1, v2_changed_at = ?1 WHERE id = ?2 AND send_suspended_at IS NULL AND " +
        "(SELECT COUNT(*) FROM sent_messages WHERE token_id = ?2 AND status IN ('bounced', 'complained') AND created_at > ?3) >= ?4 RETURNING owner_id",
    )
    .bind(nowIso(), sent.token_id, since, SUSPEND_AFTER)
    .first<{ owner_id: string }>();
  if (suspended) await audit(c.env.DB, { ownerId: suspended.owner_id, tokenId: sent.token_id, action: "send.suspended", result: "ok" });
  track(c.env, "provider_event", { type: status as "bounced" | "bounced_soft" | "complained", suspended: Boolean(suspended) });
  console.log("provider_event", JSON.stringify({ status, suspended: Boolean(suspended) }));
  return c.json({ ok: true });
}
```

`ROUTES`, at the end:

```ts
  // Bounce and complaint events from the email provider. The handler checks the provider's signature.
  "POST /internal/resend/events": { auth: "none" },
```

Router, last line: `register(app, "POST /internal/resend/events", resendEvents);`. Policy matrix: `"POST /internal/resend/events": open([404, "not_found"]), // no RESEND_WEBHOOK_SECRET in tests`.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/provider-events.test.ts test/policy-matrix.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/api/provider-events.ts src/policy.ts src/api/router.ts test/provider-events.test.ts test/policy-matrix.test.ts
git commit -m "feat: suspend sending after repeated hard bounces or complaints

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: v1 webhooks

v1 posts `email.received` to a URL the token sets. v2 keeps the documented payload and signs it (open decision D1 for the format). Shapes from openapi.json: `GET` answers `{configured, url, has_secret}`, `PUT` takes `{url, secret?}` and answers `{ok, url, secret}`. Allowed URLs: https on port 443, no credentials, no IP literals, no special-use names (`.local`, `.internal`, `.test`, ...), not `*.workers.dev` or `*.pages.dev`, and not the service's own zone. Delivery runs after the message is committed, with `redirect: "manual"` (a redirect is counted, never followed), never fails inbound delivery, and stops as soon as the token is no longer Full or is revoked. Each delivery is counted in `v1_webhook`.

**Files:**
- Create: `src/lib/webhook-url.ts`, `src/webhooks.ts`, `src/api/v1/webhook.ts`, `test/v1-webhook.test.ts`
- Modify: `src/inbound/handler.ts`, `src/index.ts`, `src/policy.ts`, `src/api/router.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/v1-webhook.test.ts
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hmacSha256, toHex } from "../src/lib/crypto";
import { kindOf, payloadFor, webhookUrlProblem } from "../src/webhooks";
import { call, signup } from "./helpers";
import { migratedAccount, mailTo, v1 } from "./v1-helpers";

afterEach(() => vi.restoreAllMocks());

describe("webhook URLs", () => {
  it("accepts public https URLs only", () => {
    expect(webhookUrlProblem("https://hooks.example.com/x", "shellmail.test")).toBeNull();
    for (const bad of [
      "http://example.com/x", "https://127.0.0.1/x", "https://localhost/x", "https://u:p@example.com/", "https://shellmail.test/api", "https://a.shellmail.test/",
      "https://x.workers.dev/hook", "https://x.pages.dev/hook", "https://host.internal/x", "https://a.local/x", "https://x.example.com:8443/x", "https://[::1]/x", "nope", 5,
    ]) {
      expect(webhookUrlProblem(bad, "shellmail.test"), String(bad)).not.toBeNull();
    }
  });

  it("formats Slack and Discord payloads as messages", () => {
    const m = { address: "a@shellmail.test", id: "em_x", from_addr: "n@github.com", from_name: "GitHub", subject: "Code", received_at: "t", otp_code: "123456", otp_link: null };
    expect(kindOf("https://hooks.slack.com/services/T/B/x")).toBe("slack");
    expect(kindOf("https://discord.com/api/webhooks/1/abc")).toBe("discord");
    expect(kindOf("https://example.com/hook")).toBe("json");
    expect(payloadFor("slack", m)).toEqual({ text: "New email to a@shellmail.test from GitHub: Code (code 123456)" });
    expect(payloadFor("json", m)).toEqual({ event: "email.received", address: m.address, email: { id: "em_x", from_addr: "n@github.com", from_name: "GitHub", subject: "Code", received_at: "t", otp_code: "123456", otp_link: null } });
  });
});

describe("/api/webhook", () => {
  it("sets, shows, replaces and deletes the token's webhook", async () => {
    const a = await migratedAccount();
    expect((await v1("GET", "/api/webhook", a.token)).json).toEqual({ configured: false, url: null, has_secret: false });
    const set = await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    expect(set.json).toMatchObject({ ok: true, url: "https://hooks.example.com/a" });
    expect(set.json.secret).toMatch(/^whsec_[a-z2-7]{32}$/);
    const again = await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/b" });
    expect(again.json.secret).not.toBe(set.json.secret);
    expect((await v1("GET", "/api/webhook", a.token)).json).toEqual({ configured: true, url: "https://hooks.example.com/b", has_secret: true });
    // A secret of the caller's choosing (openapi.json), within limits.
    expect((await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/c", secret: "my-own-secret-123456" })).json.secret).toBe("my-own-secret-123456");
    expect((await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/c", secret: "short" })).json.code).toBe("invalid_secret");
    expect((await v1("GET", "/api/webhook", a.token)).text).not.toContain("whsec_");
    expect((await v1("PUT", "/api/webhook", a.token, { url: "http://x.com" })).json.code).toBe("invalid_url");
    expect((await v1("DELETE", "/api/webhook", a.token)).json).toEqual({ ok: true, deleted: true });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first<{ n: number }>())!.n).toBe(0);
  });

  it("delivers a signed v1 payload when mail arrives, for a live Full token only", async () => {
    const a = await migratedAccount();
    const { secret } = (await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" })).json;
    const sent: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      sent.push({ url: String(url), init: init! });
      return new Response("ok");
    });
    await mailTo(a.address);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.init.body as string;
    expect(JSON.parse(body)).toMatchObject({ event: "email.received", address: a.address, email: { from_addr: "no-reply@github.com", otp_code: "482913" } });
    const headers = sent[0]!.init.headers as Record<string, string>;
    expect(headers["X-ShellMail-Signature"]).toBe(toHex(await hmacSha256(new TextEncoder().encode(secret), body)));

    // The owner lowers the token to Sandbox: no more content leaves through the webhook.
    await env.DB.prepare("UPDATE tokens SET profile = 'sandbox'").run();
    await mailTo(a.address);
    expect(sent).toHaveLength(1);
  });

  it("never follows a redirect", async () => {
    const a = await migratedAccount();
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    const inits: RequestInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      inits.push(init!);
      return new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/" } });
    });
    await mailTo(a.address);
    expect(inits).toHaveLength(1);
    expect(inits[0]!.redirect).toBe("manual");
  });

  it("never fails delivery when the webhook does", async () => {
    const a = await migratedAccount();
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("down"));
    expect((await mailTo(a.address)).rejected).toBeNull();
    expect((await v1("GET", "/api/mail", a.token)).json.emails).toHaveLength(1);
  });

  it("is deleted, URL and secret, when the owner revokes the token", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    const { owner_key } = await signup("owner@example.com");
    expect((await call("DELETE", `/v2/tokens/${a.tokenId}`, { token: owner_key })).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM webhooks").first<{ n: number }>())!.n).toBe(0);
  });
});
```

Run: `npx vitest run test/v1-webhook.test.ts`
Expected: FAIL, `src/webhooks` not found.

- [ ] **Step 2: Implement**

```ts
// src/lib/webhook-url.ts
// Explicit extensions: scripts/migrate-v1.mjs loads this file in Node too.
import { baseDomain, isValidHost } from "./domains.ts";
import { specialUseHost } from "./owner-email.ts";

// Shared hosting suffixes where anyone can stand up a receiver next to ours, including this service's own
// Workers: a webhook there could be pointed back at a ShellMail Worker.
const BLOCKED_SUFFIXES = ["workers.dev", "pages.dev"];

// https only, a real public host name (no IP literals, localhost or special-use names such as .local,
// .internal, .test), no credentials, no port other than 443, and not this service's own zone or a Workers host.
export function webhookUrlProblem(raw: unknown, serviceDomain: string): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return "must be an https URL of at most 2048 characters";
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "must be an https URL";
  }
  if (u.protocol !== "https:") return "must use https";
  if (u.username || u.password) return "must not contain credentials";
  if (u.port && u.port !== "443") return "must use the standard https port";
  const host = u.hostname.toLowerCase();
  if (!isValidHost(host) || specialUseHost(host)) return "must name a public host, not an IP address, localhost or a special-use name";
  const zone = baseDomain(serviceDomain.toLowerCase());
  if (baseDomain(host) === zone) return "must not point at this service";
  if (BLOCKED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`))) return "must not point at a workers.dev or pages.dev host";
  return null;
}
```

```ts
// src/webhooks.ts
// v1-format webhooks: one per Full token, for its own address (spec section 5). Owner webhooks and
// profile-filtered deliveries are phase 4. Logs carry ids and status codes only.
import type { Env } from "./env";
import { hmacSha256, toHex } from "./lib/crypto";
import { track } from "./metrics";
export { webhookUrlProblem } from "./lib/webhook-url";

export const WEBHOOK_TIMEOUT_MS = 10_000;

type Kind = "slack" | "discord" | "json";
export function kindOf(url: string): Kind {
  const u = new URL(url);
  if (u.hostname === "hooks.slack.com") return "slack";
  if ((u.hostname === "discord.com" || u.hostname === "discordapp.com") && u.pathname.startsWith("/api/webhooks/")) return "discord";
  return "json";
}

interface Delivered {
  address: string;
  id: string;
  from_addr: string | null;
  from_name: string | null;
  subject: string | null;
  received_at: string;
  otp_code: string | null;
  otp_link: string | null;
}

export function payloadFor(kind: Kind, m: Delivered): unknown {
  const email = { id: m.id, from_addr: m.from_addr, from_name: m.from_name, subject: m.subject, received_at: m.received_at, otp_code: m.otp_code, otp_link: m.otp_link };
  if (kind === "json") return { event: "email.received", address: m.address, email };
  const line = `New email to ${m.address} from ${m.from_name || m.from_addr || "unknown sender"}: ${m.subject ?? "(no subject)"}` + (m.otp_code ? ` (code ${m.otp_code})` : "");
  return kind === "slack" ? { text: line } : { content: line };
}

// Fires the v1 webhook of the Full token that holds this inbox, if it has one. Never throws.
export async function fireV1Webhook(env: Env, inboxId: string, messageId: string): Promise<void> {
  try {
    const row = await env.DB
      .prepare(
        "SELECT w.url, w.secret, i.address, m.id, m.from_address AS from_addr, m.from_name, m.subject, m.received_at, " +
          "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_code, " +
          "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'link' AND e.ignored_reason IS NULL ORDER BY e.rank DESC, e.rowid LIMIT 1) AS otp_link " +
          "FROM inboxes i JOIN tokens t ON t.id = i.assigned_token JOIN webhooks w ON w.token_id = t.id AND w.format = 'v1' JOIN messages m ON m.inbox_id = i.id " +
          // Deny by default: only a live Full token's own persistent address.
          "WHERE i.id = ? AND m.id = ? AND i.keep = 1 AND i.deleted_at IS NULL AND t.revoked_at IS NULL AND t.profile = 'full'",
      )
      .bind(inboxId, messageId)
      .first<Delivered & { url: string; secret: string }>();
    if (!row) return;
    const kind = kindOf(row.url);
    const body = JSON.stringify(payloadFor(kind, row));
    const signature = toHex(await hmacSha256(new TextEncoder().encode(row.secret), body));
    let res: Response;
    try {
      res = await fetch(row.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-ShellMail-Signature": signature, "User-Agent": "ShellMail-Webhook/2" },
        body,
        // A redirect is not followed: the URL was checked, wherever it redirects to was not.
        redirect: "manual",
        signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      });
    } catch (error) {
      track(env, "v1_webhook", { kind, result: "network_error" });
      throw error;
    }
    const result = res.status >= 300 && res.status < 400 ? "redirect" : res.ok ? "delivered" : "http_error";
    track(env, "v1_webhook", { kind, result });
    console.log("webhook_delivered", JSON.stringify({ message_id: messageId, status: res.status }));
  } catch (error) {
    console.warn("webhook_failed", JSON.stringify({ message_id: messageId, error: error instanceof Error ? error.name : typeof error }));
  }
}
```

```ts
// src/api/v1/webhook.ts
// PUT, GET and DELETE /api/webhook: the Full token's own v1 webhook. Shapes: v1's openapi.json.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { randomString, stableId } from "../../lib/crypto";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { nowIso } from "../../lib/time";
import { webhookUrlProblem } from "../../webhooks";
import { mailboxOf } from "./mailbox";

// A secret the caller chooses (v1 allows one): printable ASCII, 16 to 256 characters.
const SECRET = /^[\x21-\x7e]{16,256}$/;

export async function putWebhook(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const body = await readBody(c);
  const problem = webhookUrlProblem(body.url, c.env.DOMAIN);
  if (problem) throw new ApiError(400, "invalid_url", `url ${problem}.`, 'Send {"url": "https://your-server.example/webhook"}.', { field: "url" });
  if (body.secret !== undefined && (typeof body.secret !== "string" || !SECRET.test(body.secret))) {
    throw new ApiError(400, "invalid_secret", "secret must be 16 to 256 printable characters.", "Leave secret out to get a generated one.", { field: "secret" });
  }
  const url = body.url as string;
  const secret = (body.secret as string | undefined) ?? `whsec_${randomString(32)}`;
  const now = nowIso();
  // One per address, under the id the migration uses for it, so a delta run of the migration sees this change
  // (v2_changed_at) and leaves it alone.
  await c.env.DB
    .prepare(
      "INSERT INTO webhooks (id, owner_id, token_id, url, secret, format, created_at, v2_changed_at) VALUES (?1, ?2, ?3, ?4, ?5, 'v1', ?6, ?6) " +
        "ON CONFLICT(id) DO UPDATE SET token_id = excluded.token_id, url = excluded.url, secret = excluded.secret, v2_changed_at = excluded.v2_changed_at",
    )
    .bind(await stableId("whk", box.address), box.ownerId, box.tokenId, url, secret, now)
    .run();
  return c.json({ ok: true, url, secret });
}

export async function getWebhook(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const row = await c.env.DB.prepare("SELECT url, created_at FROM webhooks WHERE token_id = ? AND format = 'v1'").bind(box.tokenId).first<{ url: string; created_at: string }>();
  // Every webhook has a secret (v2 always signs); the secret itself is shown only by PUT.
  return c.json(row ? { configured: true, url: row.url, has_secret: true } : { configured: false, url: null, has_secret: false });
}

export async function deleteWebhook(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const now = nowIso();
  const [res] = await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM webhooks WHERE token_id = ? AND format = 'v1'").bind(box.tokenId),
    // So neither the migration's delta run nor a rollback brings it back.
    ...(box.origin === "v1" ? [c.env.DB.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('webhook', ?, ?)").bind(box.address, now)] : []),
  ]);
  return c.json({ ok: true, deleted: res!.meta.changes > 0 });
}
```

Deliver after store, in `src/inbound/handler.ts`:

```diff
+import { fireV1Webhook } from "../webhooks";
@@
-export async function handleEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
+export async function handleEmail(message: ForwardableEmailMessage, env: Env, ctx?: ExecutionContext): Promise<void> {
@@
   await purgeIfGone(env, storedIn, messageId);
+  // After the message is committed, and never able to fail its delivery.
+  ctx?.waitUntil(fireV1Webhook(env, storedIn, messageId));
 }
```

`src/index.ts` keeps Phase 1.5's single `handler` object, which both the plain and the Sentry-wrapped entries use, so the change is made once, inside it:

```diff
diff --git a/src/index.ts b/src/index.ts
--- a/src/index.ts
+++ b/src/index.ts
@@ -9,8 +9,8 @@ import { TELEMETRY_CRON, sendTelemetry } from "./telemetry";
 
 const handler = {
   fetch: (request: Request, env: Env, ctx: ExecutionContext) => app.fetch(request, env, ctx),
-  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
-    await handleEmail(message, env);
+  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
+    await handleEmail(message, env, ctx);
   },
   // Awaited as well as passed to waitUntil, so the Sentry wrapper sees the work finish (and flushes its
   // report) before the invocation ends.
```

(`revokeToken` already deletes the token's webhook, Task 4.)

`ROUTES`, after `"DELETE /api/mail/:id"`: `"PUT /api/webhook": FULL,`, `"GET /api/webhook": FULL,`, `"DELETE /api/webhook": FULL,`. Router, after `DELETE /api/mail/:id`:

```ts
register(app, "PUT /api/webhook", putWebhook);
register(app, "GET /api/webhook", getWebhook);
register(app, "DELETE /api/webhook", deleteWebhook);
```

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/v1-webhook.test.ts test/inbound.test.ts test/owner-admin.test.ts test/sentry-entry.test.ts test/policy-matrix.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/lib/webhook-url.ts src/webhooks.ts src/api/v1/webhook.ts src/inbound/handler.ts src/index.ts src/policy.ts src/api/router.ts test/v1-webhook.test.ts
git commit -m "feat: v1 signed email.received webhooks, no redirects, public https only

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 11: v1 account paths

- `POST /api/addresses` (v1 signup) is gone: `410` with the v2 setup command.
- `POST /api/recover` answers `200` with the same body whether or not anything matched. Every request spends one slot of the shared `OWNER_MAIL_DAILY_CAP` budget (so the budget left does not reveal accounts, and a flood gets `503 mailer_busy`), and its rate limits are keyed by HMAC digests (`ipBuckets`, `rateDigest`): 10 an hour per narrow network bucket, 3 an hour per address, never a raw IP or address. For a migrated address whose recovery email matches, it mails a **replacement** token (`tokens.replaces_token_id`): the old token keeps working until the new one is first used (`activateReplacement`, Task 3), so a stranger's request cannot cut an agent off. A newer request supersedes an older pending replacement. A recovery email on a reserved domain (ours, special-use) is never mailed. Outcomes are counted in `v1_recover`.
- `DELETE /api/addresses/me` deletes the address and its mail, revokes the token and any pending replacement, and leaves a tombstone so the migration's delta run cannot bring it back.
- `GET /api/auth/status` and `/api/auth/verify-recovery/*` follow llms.txt (open decision D2). The verify code request spends the same mail budget and skips reserved emails.

**Files:**
- Create: `src/api/v1/account.ts`, `test/v1-account.test.ts`
- Modify: `src/policy.ts`, `src/api/router.ts`, `test/policy-matrix.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/v1-account.test.ts
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { migratedAccount, mailTo, v1 } from "./v1-helpers";

beforeEach(() => {
  memoryOutbox.length = 0;
});

const tokenIn = (text: string) => /\b(sm_[a-z2-7]{32})\b/.exec(text)?.[1];

describe("POST /api/addresses", () => {
  it("is gone, and says how to upgrade", async () => {
    const r = await call("POST", "/api/addresses", { body: { local: "my-agent", recovery_email: "you@example.com" } });
    expect(r.status).toBe(410);
    expect(r.json).toMatchObject({ code: "gone", next_step: "Upgrade with: npx shellmail@2 setup" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens").first<{ n: number }>())!.n).toBe(0);
  });
});

describe("POST /api/recover", () => {
  const recover = (address: string, recovery_email: string) => call("POST", "/api/recover", { body: { address, recovery_email } });

  it("emails a new token that replaces the old one only when first used, and keeps the mail", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await mailTo(a.address);
    await v1("PUT", "/api/webhook", a.token, { url: "https://hooks.example.com/a" });
    const r = await recover(a.address, "Owner@Example.com");
    expect(r.status).toBe(200);
    expect(r.text).not.toMatch(/sm_/);
    expect(memoryOutbox).toHaveLength(1);
    expect(memoryOutbox[0]!.to).toBe("owner@example.com");
    expect(memoryOutbox[0]!.text).toMatch(/keeps working until/i);
    const fresh = tokenIn(memoryOutbox[0]!.text)!;
    // A recover request alone (anyone can make one) revokes nothing.
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(200);
    const mail = await v1("GET", "/api/mail", fresh);
    expect(mail.json).toMatchObject({ address: a.address });
    expect(mail.json.emails).toHaveLength(1);
    // The first use of the new token retires the old one and moves the address and webhook to it.
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(401);
    expect((await v1("GET", "/api/webhook", fresh)).json.url).toBe("https://hooks.example.com/a");
    expect((await v1("GET", "/api/auth/status", fresh)).json).toMatchObject({ plan: "free", daily_limit: 10 });
  });

  it("keeps only the newest pending replacement", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await recover(a.address, "owner@example.com");
    await recover(a.address, "owner@example.com");
    const [first, second] = memoryOutbox.map((m) => tokenIn(m.text)!);
    expect((await v1("GET", "/api/mail", first!)).status).toBe(401);
    expect((await v1("GET", "/api/mail", second!)).status).toBe(200);
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(401);
  });

  it("never mails a recovery address on a ShellMail domain", async () => {
    const a = await migratedAccount({ email: "agent@shellmail.test" });
    const r = await recover(a.address, "agent@shellmail.test");
    expect(r.status).toBe(200);
    expect(memoryOutbox).toEqual([]);
  });

  it("spends the shared owner-mail budget, and says so when it is gone", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    const r = await call("POST", "/api/recover", { body: { address: a.address, recovery_email: "owner@example.com" }, env: { OWNER_MAIL_DAILY_CAP: "0" } as never });
    expect(r.status).toBe(503);
    expect(memoryOutbox).toEqual([]);
  });

  it("keys its rate limits by HMAC digests, never the raw address or IP", async () => {
    const a = await migratedAccount();
    await call("POST", "/api/recover", { body: { address: a.address, recovery_email: "x@example.com" }, ip: "203.0.113.9" });
    const keys = (await env.DB.prepare("SELECT key FROM rate_events").all<{ key: string }>()).results.map((k) => k.key).join(" ");
    expect(keys).toMatch(/recover/);
    expect(keys).not.toContain(a.address);
    expect(keys).not.toContain("203.0.113");
  });

  it("answers the same and sends nothing when nothing matches", async () => {
    const a = await migratedAccount();
    const ok = await recover(a.address, "owner@example.com");
    memoryOutbox.length = 0;
    for (const [address, email] of [[a.address, "someone@else.com"], ["nobody@shellmail.test", "owner@example.com"]]) {
      const r = await recover(address!, email!);
      expect([r.status, r.json]).toEqual([ok.status, ok.json]);
    }
    expect(memoryOutbox).toEqual([]);
  });

  it("serves only addresses migrated from v1", async () => {
    const { owner_key } = await signup("owner@example.com");
    const t = (await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full", address: "new-agent" } })).json;
    memoryOutbox.length = 0;
    await recover(t.address, "owner@example.com");
    expect(memoryOutbox).toEqual([]);
  });

  it("is limited to 3 tries per address an hour", async () => {
    const a = await migratedAccount();
    for (let i = 0; i < 3; i++) expect((await recover(a.address, "x@example.com")).status).toBe(200);
    expect((await recover(a.address, "x@example.com")).status).toBe(429);
  });
});

describe("DELETE /api/addresses/me", () => {
  it("destroys the mail, revokes the token, keeps the address from reuse, and records it for rollback", async () => {
    const a = await migratedAccount();
    await mailTo(a.address);
    const r = await v1("DELETE", "/api/addresses/me", a.token);
    expect(r.json).toEqual({ ok: true, deleted: true, address: a.address });
    expect((await v1("GET", "/api/mail", a.token)).status).toBe(401);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages").first<{ n: number }>())!.n).toBe(0);
    expect((await env.MAIL.list()).objects).toEqual([]);
    expect((await env.DB.prepare("SELECT kind, ref FROM v1_deletions").all()).results).toEqual([{ kind: "address", ref: a.address }]);
    expect((await mailTo(a.address)).rejected).not.toBeNull();
  });
});

describe("/api/auth", () => {
  it("reports the plan and limit", async () => {
    const a = await migratedAccount({ plan: "shell" });
    expect((await v1("GET", "/api/auth/status", a.token)).json).toEqual({
      address: a.address, plan: "shell", daily_limit: 50, sent_today: 0,
      authentication: { recovery_email_verified: false, send_suspended: false },
    });
  });

  it("raises free to shell after the recovery email is verified", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    expect((await v1("POST", "/api/auth/verify-recovery/request", a.token, { recovery_email: "wrong@example.com" })).status).toBe(202);
    expect(memoryOutbox).toEqual([]);
    await v1("POST", "/api/auth/verify-recovery/request", a.token, { recovery_email: "owner@example.com" });
    const code = /\b(\d{6})\b/.exec(memoryOutbox[0]!.text)![1]!;
    expect((await v1("POST", "/api/auth/verify-recovery/confirm", a.token, { code: code === "000000" ? "000001" : "000000" })).json.code).toBe("invalid_code");
    expect((await v1("POST", "/api/auth/verify-recovery/confirm", a.token, { code })).json).toEqual({ ok: true, plan: "shell", daily_limit: 50 });
    expect((await v1("GET", "/api/auth/status", a.token)).json.authentication.recovery_email_verified).toBe(true);
  });

  it("does not let a plan-check code work as an owner code", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await v1("POST", "/api/auth/verify-recovery/request", a.token, { recovery_email: "owner@example.com" });
    const code = /\b(\d{6})\b/.exec(memoryOutbox[0]!.text)![1]!;
    expect((await call("POST", "/v2/owners/verify", { body: { email: "owner@example.com", code } })).json.error).toBe("invalid_code");
  });

  it("gives a migrated owner an owner key through the normal signup, without a new agent token", async () => {
    const a = await migratedAccount({ email: "owner@example.com" });
    await call("POST", "/v2/owners", { body: { email: "owner@example.com" } });
    const code = /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1]!;
    const r = await call("POST", "/v2/owners/verify", { body: { email: "owner@example.com", code } });
    expect(r.json.owner_key).toMatch(/^smo_/);
    expect(r.json.agent_token).toBeUndefined();
    const tokens = (await call("GET", "/v2/tokens", { token: r.json.owner_key })).json.tokens;
    expect(tokens).toMatchObject([{ id: a.tokenId, profile: "full", send_quota_daily: 10 }]);
  });
});
```

Run: `npx vitest run test/v1-account.test.ts`
Expected: FAIL, 404s.

- [ ] **Step 2: Implement**

```ts
// src/api/v1/account.ts
// v1 account paths. Signup is gone (spec section 9); recovery serves migrated addresses only; the rest act on
// the Full token's own address.
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { audit } from "../../audit";
import { newId, newSecret, randomCode6, safeEqual, sha256Hex } from "../../lib/crypto";
import { ApiError } from "../../lib/errors";
import { readBody } from "../../lib/http";
import { HOUR, checkRate } from "../../lib/ratelimit";
import { isoIn, nowIso } from "../../lib/time";
import { getMailer } from "../../mailer";
import { track } from "../../metrics";
import { ipBuckets, rateDigest, rateKeySecret } from "../../lib/ratekeys";
import { ownerEmailProblem } from "../../lib/owner-email";
import { takeMailBudget } from "../owners";
import { PLAN_QUOTAS, sentToday } from "../../outbound";
import { purgeInbox } from "../../purge";
import { agentOf } from "../inboxes";
import { mailboxOf } from "./mailbox";

export function addressesGone(): never {
  throw new ApiError(410, "gone", "Creating addresses this way has ended. ShellMail v2 starts every agent with a safe Sandbox token.", "Upgrade with: npx shellmail@2 setup");
}

const lower = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

// Per hour: 10 per requesting network (/32 or /64, HMAC-keyed as owner signup is, so rate_events holds no IP)
// and 3 per address (HMAC of the address, so it holds no address either).
async function rateLimitRecover(c: Context<AppEnv>, address: string): Promise<void> {
  const secret = rateKeySecret(c.env);
  const { narrow } = await ipBuckets(c.req.header("CF-Connecting-IP") ?? "unknown", secret);
  await checkRate(c.env.DB, `recover-ip:${narrow}`, 10, HOUR);
  await checkRate(c.env.DB, `recover:${await rateDigest(secret, `address:${address}`)}`, 3, HOUR);
}

// A match issues a new sm_ token and emails it to the recovery address (never in the response). The old token
// keeps working until the new one is first used (src/policy.ts, activateReplacement), so knowing an address
// and its recovery email is not enough to cut a working agent off. The answer and the mail budget spent are
// the same whether or not anything matched, and the work runs after the response.
export async function recoverV1(c: Context<AppEnv>) {
  const body = await readBody(c);
  const address = lower(body.address);
  const email = lower(body.recovery_email);
  if (!address.includes("@") || !email.includes("@")) {
    throw new ApiError(400, "invalid_request", "Send the address and its recovery email.", 'Send {"address": "name@shellmail.ai", "recovery_email": "you@example.com"}.');
  }
  await rateLimitRecover(c, address);
  // One slot of the owner-mail budget (OWNER_MAIL_DAILY_CAP), spent for every request, match or not.
  await takeMailBudget(c);
  c.executionCtx.waitUntil(reissue(c, address, email).catch((err) => console.error("v1_recover_failed", err instanceof Error ? err.name : typeof err)));
  // 200, as in v1's openapi.json.
  return c.json({ ok: true, message: "If that address and recovery email match, a new token was sent to the recovery email." });
}

async function reissue(c: Context<AppEnv>, address: string, email: string): Promise<void> {
  const db = c.env.DB;
  const old = await db
    .prepare(
      "SELECT i.id AS inbox_id, t.id AS token_id, t.owner_id, t.profile, t.send_quota_daily, t.v1_plan, t.label FROM inboxes i " +
        "JOIN owners o ON o.id = i.owner_id JOIN tokens t ON t.id = i.assigned_token " +
        "WHERE i.address = ? AND o.email = ? AND i.origin = 'v1' AND i.keep = 1 AND i.deleted_at IS NULL AND t.revoked_at IS NULL",
    )
    .bind(address, email)
    .first<{ inbox_id: string; token_id: string; owner_id: string; profile: string; send_quota_daily: number | null; v1_plan: string | null; label: string | null }>();
  if (!old) return track(c.env, "v1_recover", { result: "no_match" });
  // A recovery email on a ShellMail or special-use domain is never mailed: it could be another agent's inbox.
  if (ownerEmailProblem(email, c.env)) return track(c.env, "v1_recover", { result: "reserved_email" });
  const mailer = getMailer(c.env);
  const token = newSecret("sm");
  const tokenId = newId("tok");
  const now = nowIso();
  await db.batch([
    // Only the latest request's token can take over: an earlier unused one stops working.
    db.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE replaces_token_id = ?2 AND revoked_at IS NULL").bind(now, old.token_id),
    db
      .prepare(
        "INSERT INTO tokens (id, owner_id, token_hash, hash_scheme, profile, send_quota_daily, v1_plan, label, created_at, replaces_token_id, v2_changed_at) " +
          "VALUES (?1, ?2, ?3, 'sha256', ?4, ?5, ?6, ?7, ?8, ?9, ?8)",
      )
      .bind(tokenId, old.owner_id, await sha256Hex(token), old.profile, old.send_quota_daily, old.v1_plan, old.label, now, old.token_id),
  ]);
  await audit(db, { ownerId: old.owner_id, tokenId, action: "v1.recover", target: old.inbox_id, result: "ok", detail: { replaces: old.token_id } });
  await mailer.send({
    to: email,
    subject: "Your new ShellMail token",
    text:
      `A new token was requested for ${address}.\n\n${token}\n\n` +
      "The old token keeps working until this one is used for the first time; from then on only this one works.\n" +
      "If you did not ask for this, ignore this email: nothing changes unless this token is used.",
  });
  track(c.env, "v1_recover", { result: "reissued" });
}

// Deletes the address and all its mail, and revokes the token. The address is never handed out again.
export async function deleteAddress(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const now = nowIso();
  await c.env.DB.batch([
    // The token, and any replacement POST /api/recover issued for it.
    c.env.DB.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE (id = ?2 OR replaces_token_id = ?2) AND revoked_at IS NULL").bind(now, box.tokenId),
    c.env.DB.prepare("DELETE FROM webhooks WHERE token_id = ?").bind(box.tokenId),
    ...(box.origin === "v1" ? [c.env.DB.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('address', ?, ?)").bind(box.address, now)] : []),
  ]);
  await purgeInbox(c.env, box.inboxId);
  c.set("auditTarget", box.inboxId);
  return c.json({ ok: true, deleted: true, address: box.address });
}

export async function authStatus(c: Context<AppEnv>) {
  const box = await mailboxOf(c);
  const t = (await c.env.DB
    .prepare("SELECT t.v1_plan, t.send_quota_daily, t.send_suspended_at, o.email_verified_at FROM tokens t JOIN owners o ON o.id = t.owner_id WHERE t.id = ?")
    .bind(box.tokenId)
    .first<{ v1_plan: string | null; send_quota_daily: number | null; send_suspended_at: string | null; email_verified_at: string | null }>())!;
  return c.json({
    address: box.address,
    plan: t.v1_plan ?? "free",
    daily_limit: t.send_quota_daily ?? 0,
    sent_today: await sentToday(c.env.DB, box.tokenId),
    authentication: { recovery_email_verified: t.email_verified_at !== null, send_suspended: t.send_suspended_at !== null },
  });
}

const TIER_CODE_TTL_MS = 5 * 60_000;
const tierPurpose = (tokenId: string) => `tier:${tokenId}`;

// Sends a code to the owner's email (v1's recovery email) when the one given matches. Same answer either way.
export async function verifyRecoveryRequest(c: Context<AppEnv>) {
  const p = agentOf(c);
  await mailboxOf(c);
  const body = await readBody(c);
  await checkRate(c.env.DB, `tier-code:${p.tokenId}`, 3, HOUR);
  // The owner-mail budget, spent whether or not the email matches.
  await takeMailBudget(c);
  const owner = (await c.env.DB.prepare("SELECT email FROM owners WHERE id = ?").bind(p.ownerId).first<{ email: string }>())!;
  // After the response, so its timing does not show whether the email matched.
  if (lower(body.recovery_email) === owner.email && !ownerEmailProblem(owner.email, c.env)) {
    c.executionCtx.waitUntil(sendTierCode(c, owner.email, p.tokenId).catch((err) => console.error("tier_code_failed", err instanceof Error ? err.name : typeof err)));
  }
  return c.json({ ok: true, message: "If that is this address's recovery email, a code was sent to it." }, 202);
}

async function sendTierCode(c: Context<AppEnv>, email: string, tokenId: string): Promise<void> {
  const code = randomCode6();
  await getMailer(c.env).send({
    to: email,
    subject: "Your ShellMail verification code",
    text: `Your ShellMail verification code is ${code}. It expires in 5 minutes. If you did not ask for this, ignore this email.`,
  });
  await c.env.DB
    .prepare(
      "INSERT INTO owner_codes (email, purpose, code_hash, expires_at, attempts) VALUES (?, ?, ?, ?, 0) " +
        "ON CONFLICT(email, purpose) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0",
    )
    .bind(email, tierPurpose(tokenId), await sha256Hex(code), isoIn(TIER_CODE_TTL_MS))
    .run();
}

export async function verifyRecoveryConfirm(c: Context<AppEnv>) {
  const p = agentOf(c);
  await mailboxOf(c);
  const body = await readBody(c);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const invalid = new ApiError(400, "invalid_code", "That code is wrong, expired, or was guessed too many times.", "Request a new code with POST /api/auth/verify-recovery/request.");
  await checkRate(c.env.DB, `tier-verify:${p.tokenId}`, 10, HOUR);
  if (!/^\d{6}$/.test(code)) throw invalid;
  const owner = (await c.env.DB.prepare("SELECT email FROM owners WHERE id = ?").bind(p.ownerId).first<{ email: string }>())!;
  const purpose = tierPurpose(p.tokenId);
  // Spend an attempt before comparing, in one statement, as owner verification does.
  const live = await c.env.DB
    .prepare("UPDATE owner_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ? AND expires_at > ? AND attempts < 5 RETURNING code_hash")
    .bind(owner.email, purpose, nowIso())
    .first<{ code_hash: string }>();
  if (!live || !safeEqual(live.code_hash, await sha256Hex(code))) throw invalid;
  const claimed = await c.env.DB.prepare("DELETE FROM owner_codes WHERE email = ? AND purpose = ? AND code_hash = ?").bind(owner.email, purpose, live.code_hash).run();
  if (!claimed.meta.changes) throw invalid;
  const shell = PLAN_QUOTAS.shell!;
  await c.env.DB.batch([
    // Raises a free plan to shell; never lowers a higher one.
    c.env.DB
      .prepare("UPDATE tokens SET v1_plan = 'shell', send_quota_daily = MAX(COALESCE(send_quota_daily, 0), ?), v2_changed_at = ? WHERE id = ? AND (v1_plan IS NULL OR v1_plan = 'free')")
      .bind(shell, nowIso(), p.tokenId),
    c.env.DB.prepare("UPDATE owners SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?").bind(nowIso(), p.ownerId),
  ]);
  const t = (await c.env.DB.prepare("SELECT v1_plan, send_quota_daily FROM tokens WHERE id = ?").bind(p.tokenId).first<{ v1_plan: string; send_quota_daily: number }>())!;
  return c.json({ ok: true, plan: t.v1_plan, daily_limit: t.send_quota_daily });
}
```

`ROUTES`, after `"DELETE /api/webhook"`:

```ts
  "DELETE /api/addresses/me": FULL,
  "GET /api/auth/status": FULL,
  "POST /api/auth/verify-recovery/request": FULL,
  "POST /api/auth/verify-recovery/confirm": FULL,
  // v1's unauthenticated paths: signup is gone; recovery serves migrated addresses only.
  "POST /api/addresses": { auth: "none" },
  "POST /api/recover": { auth: "none" },
```

Router, after `DELETE /api/webhook`, in the same order. Policy matrix: `"POST /api/addresses": open([410, "gone"]),`, `"POST /api/recover": open(OK),`, and `BODIES` gains `"POST /api/recover": { address: "nobody@shellmail.test", recovery_email: "new@example.com" },`.

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/v1-account.test.ts test/policy-matrix.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/api/v1/account.ts src/policy.ts src/api/router.ts test/v1-account.test.ts test/policy-matrix.test.ts
git commit -m "feat: v1 recover with first-use replacement, delete address, auth status; signup gone

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Retention for v1 data

Migrated addresses keep mail 7 days; sent mail is kept 7 days; tombstones 30 days (they only matter during the rollback window). The three new steps report failures to Sentry under the step names added in Task 1; the retention metric's values are unchanged (Phase 1.5 picks them by name).

**Files:**
- Create: `test/v1-retention.test.ts`
- Modify: `src/retention.ts`, `test/retention.test.ts`, `test/metrics-retention.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// test/v1-retention.test.ts
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { runRetention } from "../src/retention";
import { migratedAccount, mailTo, v1 } from "./v1-helpers";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

it("deletes mail older than the inbox's message_ttl_days, with its raw object", async () => {
  const a = await migratedAccount();
  await mailTo(a.address, { subject: "old" });
  await mailTo(a.address, { subject: "new" });
  await env.DB.prepare("UPDATE messages SET received_at = ? WHERE subject = 'old'").bind(ago(8)).run();
  const summary = await runRetention(env);
  expect(summary.messages_expired).toBe(1);
  expect((await v1("GET", "/api/mail", a.token)).json.emails.map((e: any) => e.subject)).toEqual(["new"]);
  expect((await env.MAIL.list({ prefix: `${a.inboxId}/` })).objects).toHaveLength(1);
});

it("keeps mail in inboxes without a message ttl", async () => {
  const a = await migratedAccount();
  await env.DB.prepare("UPDATE inboxes SET message_ttl_days = NULL").run();
  await mailTo(a.address);
  await env.DB.prepare("UPDATE messages SET received_at = ?").bind(ago(400)).run();
  expect((await runRetention(env)).messages_expired).toBe(0);
});

it("deletes sent mail after 7 days and rollback tombstones after 30", async () => {
  const a = await migratedAccount();
  await v1("POST", "/api/mail/send", a.token, { to: "u@example.com", subject: "s", body_text: "b" });
  await env.DB.prepare("UPDATE sent_messages SET created_at = ?").bind(ago(8)).run();
  await env.DB.prepare("INSERT INTO v1_deletions (kind, ref, deleted_at) VALUES ('mail', 'x', ?), ('mail', 'y', ?)").bind(ago(31), ago(1)).run();
  expect(await runRetention(env)).toMatchObject({ sent_deleted: 1, v1_deletions_deleted: 1 });
});
```

```diff
diff --git a/test/retention.test.ts b/test/retention.test.ts
--- a/test/retention.test.ts
+++ b/test/retention.test.ts
@@ -44,7 +44,7 @@ it("purges expired inboxes, old codes, rate events and old audit entries", async
 
   const summary = await runRetention(env);
 
-  expect(summary).toEqual({ inboxes_purged: 1, inboxes_failed: 0, codes_deleted: 1, rate_events_deleted: 1, audit_deleted: 1 });
+  expect(summary).toEqual({ inboxes_purged: 1, inboxes_failed: 0, codes_deleted: 1, rate_events_deleted: 1, audit_deleted: 1, messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0 });
   expect((await env.DB.prepare("SELECT deleted_at FROM inboxes WHERE id = ?").bind(inbox.inbox_id).first<any>()).deleted_at).toBeTruthy();
   expect(await env.MAIL.head(key)).toBeNull();
   expect(await env.MAIL.head(keptKey)).not.toBeNull();
@@ -56,7 +56,7 @@ it("purges expired inboxes, old codes, rate events and old audit entries", async
   expect(await count("audit_log WHERE action = 'owner.signup'")).toBe(1);
 
   // Running again finds nothing left to do.
-  expect(await runRetention(env)).toEqual({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 0, audit_deleted: 0 });
+  expect(await runRetention(env)).toEqual({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 0, audit_deleted: 0, messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0 });
 });
 
 it("finishes purging a queued deleted inbox that still holds mail", async () => {
@@ -318,5 +318,5 @@ it("runs from the scheduled handler and logs counts only", async () => {
   await waitOnExecutionContext(ctx);
 
   expect(await count("rate_events")).toBe(0);
-  expect(logged).toHaveBeenCalledWith("retention_run", JSON.stringify({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 1, audit_deleted: 0 }));
+  expect(logged).toHaveBeenCalledWith("retention_run", JSON.stringify({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 1, audit_deleted: 0, messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0 }));
 });
```

```diff
diff --git a/test/metrics-retention.test.ts b/test/metrics-retention.test.ts
--- a/test/metrics-retention.test.ts
+++ b/test/metrics-retention.test.ts
@@ -31,7 +31,7 @@ it("writes a retention point the vocabulary accepts, never a rejected one", asyn
 });
 
 it("keeps recording if RetentionSummary gains a field: values are picked by name", () => {
-  const summary = { inboxes_purged: 1, inboxes_failed: 0, codes_deleted: 2, rate_events_deleted: 3, audit_deleted: 4, some_new_count: 9 };
+  const summary = { inboxes_purged: 1, inboxes_failed: 0, codes_deleted: 2, rate_events_deleted: 3, audit_deleted: 4, messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0, some_new_count: 9 };
   const values = retentionValues(summary);
   expect(Object.keys(values)).toEqual(Object.keys(VALUES.retention_run));
   expect(toDataPoint("retention_run", { had_failures: false }, values)).toEqual({
@@ -42,7 +42,7 @@ it("keeps recording if RetentionSummary gains a field: values are picked by name
 });
 
 it("clamps a count above the vocabulary's limit instead of dropping the run", () => {
-  const values = retentionValues({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 2_500_000, audit_deleted: 7 });
+  const values = retentionValues({ inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 2_500_000, audit_deleted: 7, messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0 });
   expect(values.rate_events_deleted).toBe(MAX_COUNT);
   expect(toDataPoint("retention_run", { had_failures: false }, values)?.doubles).toEqual([1, 0, 0, 0, MAX_COUNT, 7]);
 });
```

Run: `npx vitest run test/v1-retention.test.ts test/retention.test.ts test/metrics-retention.test.ts`
Expected: FAIL, no `messages_expired` in the summary.

- [ ] **Step 2: Implement**

```diff
diff --git a/src/retention.ts b/src/retention.ts
--- a/src/retention.ts
+++ b/src/retention.ts
@@ -4,7 +4,8 @@ import type { Env } from "./env";
 import { HOUR } from "./lib/ratelimit";
 import { nowIso } from "./lib/time";
 import { clampCount, track, type Values } from "./metrics";
-import { purgeInbox } from "./purge";
+import { SENT_RETENTION_DAYS } from "./outbound";
+import { purgeInbox, purgeMessages } from "./purge";
 import { report, type RetentionStep } from "./sentry";
 import { readSettings } from "./settings";
 
@@ -27,6 +28,9 @@ export interface RetentionSummary {
   codes_deleted: number;
   rate_events_deleted: number;
   audit_deleted: number;
+  messages_expired: number;
+  sent_deleted: number;
+  v1_deletions_deleted: number;
 }
 
 // The values recorded for a run, picked by name, so a field added to RetentionSummary later can't make the
@@ -152,9 +156,29 @@ async function purgeInboxes(env: Env, deadline: number, summary: RetentionSummar
   }
 }
 
+// Most messages one run deletes for age (inboxes with message_ttl_days, such as migrated v1 addresses).
+const MESSAGE_BATCH = 500;
+// Tombstones only matter while a rollback to v1 is possible (7 days); kept longer to be safe.
+const V1_DELETIONS_DAYS = 30;
+
+async function expireMessages(env: Env, summary: RetentionSummary): Promise<void> {
+  const { results } = await env.DB
+    .prepare(
+      "SELECT m.id FROM inboxes i JOIN messages m ON m.inbox_id = i.id WHERE i.message_ttl_days IS NOT NULL AND i.deleted_at IS NULL " +
+        "AND m.received_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || i.message_ttl_days || ' days') LIMIT ?",
+    )
+    .bind(MESSAGE_BATCH)
+    .all<{ id: string }>();
+  await purgeMessages(env, results.map((r) => r.id));
+  summary.messages_expired = results.length;
+}
+
 export async function runRetention(env: Env, { budgetMs = BUDGET_MS, auditQueries = AUDIT_QUERIES } = {}): Promise<RetentionSummary> {
   const start = Date.now();
-  const summary: RetentionSummary = { inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 0, audit_deleted: 0 };
+  const summary: RetentionSummary = {
+    inboxes_purged: 0, inboxes_failed: 0, codes_deleted: 0, rate_events_deleted: 0, audit_deleted: 0,
+    messages_expired: 0, sent_deleted: 0, v1_deletions_deleted: 0,
+  };
   // One failing step must not stop the others.
   const step = async (name: RetentionStep, run: () => Promise<void>) => {
     try {
@@ -175,6 +199,13 @@ export async function runRetention(env: Env, { budgetMs = BUDGET_MS, auditQuerie
   });
   // Audit goes before the purges, which can use up the query allowance, but gets only a quarter of the time.
   await step("audit", () => pruneAudit(env.DB, auditQueries, start + budgetMs / 4, summary));
+  await step("messages", () => expireMessages(env, summary));
+  await step("sent", async () => {
+    summary.sent_deleted = await deleted(env.DB.prepare("DELETE FROM sent_messages WHERE created_at < ?").bind(cutoff(SENT_RETENTION_DAYS)));
+  });
+  await step("v1_deletions", async () => {
+    summary.v1_deletions_deleted = await deleted(env.DB.prepare("DELETE FROM v1_deletions WHERE deleted_at < ?").bind(cutoff(V1_DELETIONS_DAYS)));
+  });
   await step("inboxes", () => purgeInboxes(env, start + budgetMs, summary));
 
   console.log("retention_run", JSON.stringify(summary));
```

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/v1-retention.test.ts test/retention.test.ts test/metrics-retention.test.ts test/sentry.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/retention.ts test/v1-retention.test.ts test/retention.test.ts test/metrics-retention.test.ts
git commit -m "feat: retention for migrated mail, sent mail and tombstones

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: v1 tools and the Full-token policy check

`test/policy-matrix.test.ts` drives every rule with Sandbox and owner credentials. This task drives every v1 path with Full credentials: a sibling Full token, a stranger's Full token, a revoked one, an owner key and a Sandbox token, and checks that none of them sees or changes the first token's mail.

**Files:**
- Create: `test/v1-policy.test.ts`
- Modify: `src/policy.ts` (v1 tools)

- [ ] **Step 1: Write the failing test**

```ts
// test/v1-policy.test.ts
// Every v1 path driven with Full credentials. test/policy-matrix.test.ts drives them with Sandbox ones.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ROUTES } from "../src/policy";
import { call, signup } from "./helpers";
import { migratedAccount, mailTo, onlyEmailId } from "./v1-helpers";

const V1_ROUTES = Object.keys(ROUTES).filter((k) => ROUTES[k]!.auth === "agent" && (ROUTES[k] as { minProfile: string }).minProfile === "full");
const BODY = "BODY_MARKER_7Hq2";

const BODIES: Record<string, unknown> = {
  "POST /api/mail/send": { to: "user@example.com", subject: "s", body_text: "b" },
  "PATCH /api/mail/:id": { is_read: true },
  "PUT /api/webhook": { url: "https://hooks.example.com/x" },
  "POST /api/auth/verify-recovery/request": { recovery_email: "nobody@example.com" },
  "POST /api/auth/verify-recovery/confirm": { code: "000000" },
};

async function world() {
  const mine = await migratedAccount({ email: "a@example.com", local: "mine" });
  // Same owner, another address: a sibling must not reach this one's mail.
  const sibling = await migratedAccount({ email: "a@example.com", local: "sibling" });
  const stranger = await migratedAccount({ email: "b@example.com", local: "stranger" });
  await mailTo(mine.address, { text: `Your code is 482913 ${BODY}` });
  const emailId = await onlyEmailId();
  const thread = (await env.DB.prepare("SELECT thread_id FROM messages").first<{ thread_id: string }>())!.thread_id;
  const path = (route: string) => route.split(" ")[1]!.replace("/threads/:id", `/threads/${thread}`).replace(":id", emailId);
  return { mine, sibling, stranger, emailId, path };
}

describe("v1 paths with Full tokens", () => {
  it.each(V1_ROUTES)("%s: the owner's Full token works; a sibling or stranger reaches nothing of it", async (route) => {
    const { mine, sibling, stranger, emailId, path } = await world();
    const [method] = route.split(" ") as [string];
    for (const other of [sibling, stranger]) {
      const r = await call(method, path(route), { token: other.token, body: BODIES[route] });
      expect(r.text, route).not.toContain(BODY);
      expect(r.text, route).not.toContain(emailId);
      expect(r.text, route).not.toContain(mine.address);
    }
    // Still there after the others tried.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?").bind(emailId).first<{ n: number }>())!.n).toBe(1);
    const own = await call(method, path(route), { token: mine.token, body: BODIES[route] });
    expect(own.status, route).toBeLessThan(500);
    expect([401, 403], route).not.toContain(own.status);
  });

  it("the owner key and Sandbox tokens of the same owner get no mail through v1 paths", async () => {
    const { path } = await world();
    // A migrated owner's signup is a recovery: it returns the owner key only.
    const { owner_key } = await signup("a@example.com");
    const agent_token = (await call("POST", "/v2/tokens", { token: owner_key, body: {} })).json.token;
    for (const route of V1_ROUTES) {
      const [method] = route.split(" ") as [string];
      for (const token of [owner_key, agent_token]) {
        const r = await call(method, path(route), { token, body: BODIES[route] });
        expect(r.status, route).toBe(403);
        expect(r.text).not.toContain(BODY);
      }
    }
  });

  it("a revoked migrated token is refused everywhere", async () => {
    const { mine, path } = await world();
    await env.DB.prepare("UPDATE tokens SET revoked_at = '2026-12-01T00:00:00.000Z' WHERE id = ?").bind(mine.tokenId).run();
    for (const route of V1_ROUTES) {
      const [method] = route.split(" ") as [string];
      expect((await call(method, path(route), { token: mine.token, body: BODIES[route] })).status, route).toBe(401);
    }
  });

  it("GET /v2/me offers a Full token every v1 tool", async () => {
    const { mine } = await world();
    const tools = (await call("GET", "/v2/me", { token: mine.token })).json.tools;
    expect(tools.filter((t: string) => t.startsWith("shellmail_")).sort()).toEqual([
      "shellmail_delete", "shellmail_inbox", "shellmail_mark_read", "shellmail_otp", "shellmail_read",
      "shellmail_search", "shellmail_send", "shellmail_sent", "shellmail_thread", "shellmail_threads",
    ]);
  });

  it("serves GET /api/mail/otp from its own handler, not as an email id", async () => {
    const { mine } = await world();
    await call("GET", "/api/mail/otp", { token: mine.token });
    const row = await env.DB.prepare("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1").first<{ action: string }>();
    expect(row!.action).toBe("GET /api/mail/otp");
  });
});
```

Run: `npx vitest run test/v1-policy.test.ts`
Expected: FAIL only in "GET /v2/me offers a Full token every v1 tool".

- [ ] **Step 2: Add the v1 tools**

Append to `TOOLS` in `src/policy.ts` (`test/me.test.ts` checks that each names an existing Full route):

```ts
  shellmail_inbox: { profile: "full", v1: true, routes: ["GET /api/mail"] },
  shellmail_read: { profile: "full", v1: true, routes: ["GET /api/mail/:id"] },
  shellmail_otp: { profile: "full", v1: true, routes: ["GET /api/mail/otp"] },
  shellmail_send: { profile: "full", v1: true, routes: ["POST /api/mail/send"] },
  shellmail_search: { profile: "full", v1: true, routes: ["GET /api/mail/search"] },
  shellmail_sent: { profile: "full", v1: true, routes: ["GET /api/mail/sent"] },
  shellmail_delete: { profile: "full", v1: true, routes: ["DELETE /api/mail/:id"] },
  shellmail_mark_read: { profile: "full", v1: true, routes: ["PATCH /api/mail/:id"] },
  shellmail_threads: { profile: "full", v1: true, routes: ["GET /api/mail/threads"] },
  shellmail_thread: { profile: "full", v1: true, routes: ["GET /api/mail/threads/:id"] },
```

- [ ] **Step 3: Check the finished policy, router and matrix against these files**

`src/policy.ts`:

```ts
// src/policy.ts
import { sha256Hex } from "./lib/crypto";
import { ApiError } from "./lib/errors";
import { nowIso } from "./lib/time";

export type Profile = "sandbox" | "reader" | "full";
const RANK: Record<Profile, number> = { sandbox: 0, reader: 1, full: 2 };

export const atLeast = (profile: Profile, min: Profile) => RANK[profile] >= RANK[min];

export type RouteRule = { auth: "none" } | { auth: "owner" } | { auth: "agent"; minProfile: Profile };

const FULL: RouteRule = { auth: "agent", minProfile: "full" };

// Deny by default: a route can only be registered if it has a rule here (see src/api/app.ts).
// Hono runs matching routes in registration order, so static /api/mail/* paths are registered before /api/mail/:id.
export const ROUTES: Record<string, RouteRule> = {
  "GET /health": { auth: "none" },
  "POST /v2/owners": { auth: "none" },
  "POST /v2/owners/verify": { auth: "none" },
  "POST /v2/owners/recover": { auth: "none" },
  "POST /v2/telemetry": { auth: "none" },
  "POST /v2/tokens": { auth: "owner" },
  "GET /v2/tokens": { auth: "owner" },
  "PATCH /v2/tokens/:id": { auth: "owner" },
  "DELETE /v2/tokens/:id": { auth: "owner" },
  "PUT /v2/settings": { auth: "owner" },
  "GET /v2/owner/inboxes": { auth: "owner" },
  "DELETE /v2/owner/inboxes/:id": { auth: "owner" },
  "GET /v2/audit": { auth: "owner" },
  "GET /v2/emails/:id/raw": { auth: "owner" },
  "GET /v2/me": { auth: "agent", minProfile: "sandbox" },
  "POST /v2/inboxes": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes": { auth: "agent", minProfile: "sandbox" },
  "DELETE /v2/inboxes/:id": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes/:id/code": { auth: "agent", minProfile: "sandbox" },
  "GET /v2/inboxes/:id/emails": { auth: "agent", minProfile: "sandbox" },
  // v1-compatible paths (spec section 9): Full tokens only.
  "GET /api/mail": FULL,
  "GET /api/mail/otp": FULL,
  "GET /api/mail/search": FULL,
  "GET /api/mail/sent": FULL,
  "GET /api/mail/threads": FULL,
  "GET /api/mail/threads/:id": FULL,
  "POST /api/mail/send": FULL,
  "GET /api/mail/:id": FULL,
  "PATCH /api/mail/:id": FULL,
  "DELETE /api/mail/:id": FULL,
  "PUT /api/webhook": FULL,
  "GET /api/webhook": FULL,
  "DELETE /api/webhook": FULL,
  "DELETE /api/addresses/me": FULL,
  "GET /api/auth/status": FULL,
  "POST /api/auth/verify-recovery/request": FULL,
  "POST /api/auth/verify-recovery/confirm": FULL,
  // v1's unauthenticated paths: signup is gone; recovery serves migrated addresses only.
  "POST /api/addresses": { auth: "none" },
  "POST /api/recover": { auth: "none" },
  // Bounce and complaint events from the email provider. The handler checks the provider's signature.
  "POST /internal/resend/events": { auth: "none" },
};

// The tools a client may offer for each profile, with the routes each one calls. GET /v2/me returns them, so
// clients (MCP tools/list, CLI help) never offer a tool the server would refuse. v1 tools need a v1 address.
export const TOOLS: Record<string, { profile: Profile; v1?: true; routes: string[] }> = {
  create_inbox: { profile: "sandbox", routes: ["POST /v2/inboxes"] },
  wait_for_code: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/code"] },
  wait_for_email: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/emails"] },
  list_emails: { profile: "sandbox", routes: ["GET /v2/inboxes/:id/emails", "GET /v2/inboxes"] },
  delete_inbox: { profile: "sandbox", routes: ["DELETE /v2/inboxes/:id"] },
  shellmail_inbox: { profile: "full", v1: true, routes: ["GET /api/mail"] },
  shellmail_read: { profile: "full", v1: true, routes: ["GET /api/mail/:id"] },
  shellmail_otp: { profile: "full", v1: true, routes: ["GET /api/mail/otp"] },
  shellmail_send: { profile: "full", v1: true, routes: ["POST /api/mail/send"] },
  shellmail_search: { profile: "full", v1: true, routes: ["GET /api/mail/search"] },
  shellmail_sent: { profile: "full", v1: true, routes: ["GET /api/mail/sent"] },
  shellmail_delete: { profile: "full", v1: true, routes: ["DELETE /api/mail/:id"] },
  shellmail_mark_read: { profile: "full", v1: true, routes: ["PATCH /api/mail/:id"] },
  shellmail_threads: { profile: "full", v1: true, routes: ["GET /api/mail/threads"] },
  shellmail_thread: { profile: "full", v1: true, routes: ["GET /api/mail/threads/:id"] },
};

export function toolsFor(profile: Profile, hasV1Address: boolean): string[] {
  return Object.entries(TOOLS)
    .filter(([, t]) => atLeast(profile, t.profile) && (!t.v1 || hasV1Address))
    .map(([name]) => name);
}

export type Principal =
  | { kind: "owner"; ownerId: string }
  | { kind: "agent"; ownerId: string; tokenId: string; profile: Profile }
  | { kind: "anonymous" }
  | { kind: "invalid" };

// How agent tokens are stored. Migrated v1 tokens (sm_) are stored as SHA-256 hex like v2's (sma_), whatever
// form v1 kept them in (the migration converts). A scheme is added here only if v1's storage cannot be
// converted; see docs/migration.md, "Token storage".
export const HASH_SCHEMES: Record<string, (secret: string) => Promise<string>> = { sha256: sha256Hex };
const SCHEMES_FOR = { sma_: ["sha256"], sm_: Object.keys(HASH_SCHEMES) } as const;

async function findToken(db: D1Database, secret: string, schemes: readonly string[]) {
  for (const scheme of schemes) {
    const row = await db
      .prepare("SELECT id, owner_id, profile, replaces_token_id FROM tokens WHERE token_hash = ? AND hash_scheme = ? AND revoked_at IS NULL")
      .bind(await HASH_SCHEMES[scheme]!(secret), scheme)
      .first<{ id: string; owner_id: string; profile: Profile; replaces_token_id: string | null }>();
    if (row) return row;
  }
  return null;
}

// The first use of a token POST /api/recover issued: it takes over the old token's address and webhook, and
// the old token (and any other replacement for it) stops working. One batch, so the address is never left
// without a token; running it twice (two first requests at once) changes nothing more.
async function activateReplacement(db: D1Database, tokenId: string, oldId: string): Promise<void> {
  const now = nowIso();
  await db.batch([
    db.prepare("UPDATE tokens SET replaces_token_id = NULL WHERE id = ? AND replaces_token_id = ?").bind(tokenId, oldId),
    db.prepare("UPDATE inboxes SET assigned_token = ?1 WHERE assigned_token = ?2 AND keep = 1").bind(tokenId, oldId),
    db.prepare("UPDATE webhooks SET token_id = ?1, v2_changed_at = ?3 WHERE token_id = ?2").bind(tokenId, oldId, now),
    db.prepare("UPDATE tokens SET revoked_at = ?1, v2_changed_at = ?1 WHERE (id = ?2 OR (replaces_token_id = ?2 AND id != ?3)) AND revoked_at IS NULL").bind(now, oldId, tokenId),
  ]);
}

export async function authenticate(db: D1Database, header: string | undefined): Promise<Principal> {
  if (!header) return { kind: "anonymous" };
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!m) return { kind: "invalid" };
  const secret = m[1]!;
  if (secret.startsWith("smo_")) {
    const hash = await sha256Hex(secret);
    const row = await db.prepare("SELECT id FROM owners WHERE owner_key_hash = ?").bind(hash).first<{ id: string }>();
    return row ? { kind: "owner", ownerId: row.id } : { kind: "invalid" };
  }
  const prefix = secret.startsWith("sma_") ? "sma_" : secret.startsWith("sm_") ? "sm_" : null;
  if (!prefix) return { kind: "invalid" };
  const row = await findToken(db, secret, SCHEMES_FOR[prefix]);
  if (!row) return { kind: "invalid" };
  if (row.replaces_token_id) await activateReplacement(db, row.id, row.replaces_token_id);
  await db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").bind(nowIso(), row.id).run();
  return { kind: "agent", ownerId: row.owner_id, tokenId: row.id, profile: row.profile };
}

export function authorize(rule: RouteRule, p: Principal): void {
  if (rule.auth === "none") return;
  if (p.kind === "anonymous" || p.kind === "invalid") {
    throw new ApiError(401, "unauthorized", "Missing or invalid credentials.", "Send Authorization: Bearer <token>.");
  }
  if (rule.auth === "owner" && p.kind !== "owner") {
    throw new ApiError(403, "wrong_credential", "This endpoint needs the owner key, not an agent token.", "Ask your human to do this with their owner key.");
  }
  if (rule.auth === "agent") {
    if (p.kind !== "agent") {
      throw new ApiError(403, "wrong_credential", "This endpoint needs an agent token, not the owner key.", "Create an agent token with POST /v2/tokens and use it here.");
    }
    // Written as "not at least" so an unknown profile value (undefined rank) is denied.
    if (!(RANK[p.profile] >= RANK[rule.minProfile])) {
      throw new ApiError(403, "not_in_profile", `This tool needs the ${rule.minProfile} profile; this token has ${p.profile}.`, "Ask your owner to change this token's profile.", { required_profile: rule.minProfile });
    }
    return;
  }
  if (rule.auth === "owner") return;
  // Any other rule kind is denied, so adding a new kind can't open a route by accident.
  throw new ApiError(403, "forbidden", "This endpoint is not available.", "Check the API documentation.");
}
```

`src/api/router.ts`:

```ts
// src/api/router.ts
import { createApp, register } from "./app";
import { withCodeMetrics } from "./code-metrics";
import { createInbox, deleteInbox, listEmails, listInboxes, waitForCode } from "./inboxes";
import { me } from "./me";
import { createToken, deleteOwnerInbox, listAudit, listOwnerInboxes, listTokens, rawEmail, revokeToken, updateSettings, updateToken } from "./owner-admin";
import { createOwner, recoverOwner, verifyOwner } from "./owners";
import { receiveTelemetry } from "./telemetry";
import { resendEvents } from "./provider-events";
import { addressesGone, authStatus, deleteAddress, recoverV1, verifyRecoveryConfirm, verifyRecoveryRequest } from "./v1/account";
import { deleteMail, listMail, readMail, searchMail, updateMail } from "./v1/mail";
import { getOtp } from "./v1/otp";
import { listSent, sendMail } from "./v1/send";
import { getThread, listThreads } from "./v1/threads";
import { deleteWebhook, getWebhook, putWebhook } from "./v1/webhook";

export const app = createApp();

// v1 clients read {service, status, domain} (openapi.json); ok stays for v2 monitors.
register(app, "GET /health", (c) => c.json({ ok: true, service: "shellmail", status: "ok", domain: c.env.DOMAIN }));
register(app, "POST /v2/telemetry", receiveTelemetry);
register(app, "POST /v2/owners", createOwner);
register(app, "POST /v2/owners/verify", verifyOwner);
register(app, "POST /v2/owners/recover", recoverOwner);
register(app, "POST /v2/tokens", createToken);
register(app, "GET /v2/tokens", listTokens);
register(app, "PATCH /v2/tokens/:id", updateToken);
register(app, "DELETE /v2/tokens/:id", revokeToken);
register(app, "PUT /v2/settings", updateSettings);
register(app, "GET /v2/owner/inboxes", listOwnerInboxes);
register(app, "DELETE /v2/owner/inboxes/:id", deleteOwnerInbox);
register(app, "GET /v2/audit", listAudit);
register(app, "GET /v2/me", me);
register(app, "POST /v2/inboxes", createInbox);
register(app, "GET /v2/inboxes", listInboxes);
register(app, "DELETE /v2/inboxes/:id", deleteInbox);
register(app, "GET /v2/inboxes/:id/code", withCodeMetrics(waitForCode));
register(app, "GET /v2/inboxes/:id/emails", listEmails);
register(app, "GET /v2/emails/:id/raw", rawEmail);
// v1 adapter. Static /api/mail/* paths first: Hono tries matching routes in registration order.
register(app, "GET /api/mail", listMail);
register(app, "GET /api/mail/otp", getOtp);
register(app, "GET /api/mail/search", searchMail);
register(app, "GET /api/mail/sent", listSent);
register(app, "GET /api/mail/threads", listThreads);
register(app, "GET /api/mail/threads/:id", getThread);
register(app, "POST /api/mail/send", sendMail);
register(app, "GET /api/mail/:id", readMail);
register(app, "PATCH /api/mail/:id", updateMail);
register(app, "DELETE /api/mail/:id", deleteMail);
register(app, "PUT /api/webhook", putWebhook);
register(app, "GET /api/webhook", getWebhook);
register(app, "DELETE /api/webhook", deleteWebhook);
register(app, "DELETE /api/addresses/me", deleteAddress);
register(app, "GET /api/auth/status", authStatus);
register(app, "POST /api/auth/verify-recovery/request", verifyRecoveryRequest);
register(app, "POST /api/auth/verify-recovery/confirm", verifyRecoveryConfirm);
register(app, "POST /api/addresses", addressesGone);
register(app, "POST /api/recover", recoverV1);
register(app, "POST /internal/resend/events", resendEvents);
```

`test/policy-matrix.test.ts`, all Phase 2 changes together:

```diff
diff --git a/test/policy-matrix.test.ts b/test/policy-matrix.test.ts
--- a/test/policy-matrix.test.ts
+++ b/test/policy-matrix.test.ts
@@ -2,6 +2,7 @@
 // tested in app.test.ts; here every rule is driven with every kind of credential.
 import { env } from "cloudflare:workers";
 import { describe, expect, it } from "vitest";
+import { isV1Path } from "../src/lib/errors";
 import { ROUTES } from "../src/policy";
 import { call, deliver, deliverRaw, pass, signup, unparsable } from "./helpers";
 
@@ -34,6 +35,9 @@ type Row = readonly [Outcome, Outcome, Outcome, Outcome, Outcome, Outcome, Outco
 const open = (o: Outcome): Row => [o, o, o, o, o, o, o, o]; // public: the credential is ignored
 const ownerRoute = (own: Outcome, other: Outcome): Row => [UNAUTH, UNAUTH, UNAUTH, own, WRONG, other, WRONG, WRONG];
 const agentRoute = (own: Outcome, other: Outcome): Row => [UNAUTH, UNAUTH, UNAUTH, WRONG, own, WRONG, other, other];
+// The agent tokens here are Sandbox tokens: v1 paths refuse them all. test/v1-policy.test.ts drives them with Full tokens.
+const NOT_IN_PROFILE: Outcome = [403, "not_in_profile"];
+const fullRoute: Row = [UNAUTH, UNAUTH, UNAUTH, WRONG, NOT_IN_PROFILE, WRONG, NOT_IN_PROFILE, NOT_IN_PROFILE];
 
 const MATRIX: Record<string, Row> = {
   "GET /health": open(OK),
@@ -44,17 +48,23 @@ const MATRIX: Record<string, Row> = {
   "POST /v2/telemetry": open([404, "not_found"]),
   "POST /v2/tokens": ownerRoute(CREATED, CREATED),
   "GET /v2/tokens": ownerRoute(OK, OK),
+  "PATCH /v2/tokens/:id": ownerRoute(OK, GONE),
   "DELETE /v2/tokens/:id": ownerRoute(OK, GONE),
   "PUT /v2/settings": ownerRoute(OK, OK),
   "GET /v2/owner/inboxes": ownerRoute(OK, OK),
   "DELETE /v2/owner/inboxes/:id": ownerRoute(OK, GONE),
   "GET /v2/audit": ownerRoute(OK, OK),
   "GET /v2/emails/:id/raw": ownerRoute(OK, GONE),
+  "GET /v2/me": agentRoute(OK, OK),
   "POST /v2/inboxes": agentRoute(CREATED, CREATED),
   "GET /v2/inboxes": agentRoute(OK, OK),
   "DELETE /v2/inboxes/:id": agentRoute(OK, GONE),
   "GET /v2/inboxes/:id/code": agentRoute(OK, GONE),
   "GET /v2/inboxes/:id/emails": agentRoute(OK, GONE),
+  "POST /api/addresses": open([410, "gone"]),
+  "POST /api/recover": open(OK),
+  "POST /internal/resend/events": open([404, "not_found"]), // no RESEND_WEBHOOK_SECRET in tests
+  ...Object.fromEntries(Object.keys(ROUTES).filter((k) => ROUTES[k]!.auth === "agent" && (ROUTES[k] as { minProfile: string }).minProfile === "full").map((k) => [k, fullRoute])),
 };
 
 const BODIES: Record<string, unknown> = {
@@ -63,6 +73,8 @@ const BODIES: Record<string, unknown> = {
   "POST /v2/owners/recover": { email: "new@example.com" },
   "POST /v2/telemetry": { schema: 1, version: "2.0.0", inbox_count_bucket: 1, profile_counts_bucketed: { sandbox: 1, reader: 0, full: 0 } },
   "POST /v2/tokens": {},
+  "PATCH /v2/tokens/:id": { label: "renamed" },
+  "POST /api/recover": { address: "nobody@shellmail.test", recovery_email: "new@example.com" },
   "PUT /v2/settings": { default_ttl: "30m" },
   "POST /v2/inboxes": {},
 };
@@ -91,6 +103,8 @@ async function world() {
   };
   const ids: Record<string, string> = {
     "/v2/tokens/:id": spare.id,
+    "/api/mail/:id": email!.id,
+    "/api/mail/threads/:id": "th_aaaaaaaaaaaaaaaa",
     "/v2/emails/:id/raw": email!.id,
     "/v2/owner/inboxes/:id": inbox.inbox_id,
     "/v2/inboxes/:id": inbox.inbox_id,
@@ -125,13 +139,15 @@ describe("policy matrix", () => {
     const before = await stateOfA();
     const r = await call(method, path.replace(":id", ids[path] ?? ""), { token: tokens[who], body: BODIES[route] });
     expect(r.status).toBe(status);
-    expect(r.json?.error).toBe(error);
+    // v1 paths put the code in `code` (their `error` is the message, as v1 sends it).
+    expect(isV1Path(route.split(" ")[1]!) ? r.json?.code : r.json?.error).toBe(error);
     if (who.startsWith("other owner") && ROUTES[route]!.auth !== "none") {
       for (const id of aIds) expect(r.text).not.toContain(id);
       expect(await stateOfA()).toEqual(before);
     }
     if (who === "sibling agent token" && ROUTES[route]!.auth === "agent") {
-      for (const id of aIds) expect(r.text).not.toContain(id);
+      // GET /v2/me names the sibling's own token id, which is in aIds.
+      for (const id of aIds) if (!(route === "GET /v2/me" && id === ids["/v2/tokens/:id"])) expect(r.text).not.toContain(id);
       if (status !== 201) expect(await stateOfA()).toEqual(before);
     }
   });
```

- [ ] **Step 4: Run everything**

Run: `npm test && npm run typecheck`
Expected: PASS (all Phase 1 and 1.5 tests included).

- [ ] **Step 5: Commit**

```bash
git add src/policy.ts test/v1-policy.test.ts
git commit -m "test: v1 paths driven with every Full-token credential; v1 tools

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14: Migration library

A pure function from canonical v1 rows to v2 statements. It never sees v1's schema: the owner's SELECTs (Task 15, `v1-mapping.json`) turn v1's tables into these rows.

- **Names first.** Every v1 local part (live, and v1's 14-day held names from the optional `held_names` query) goes into `v1_reserved_names`; `namesOnly` builds just those rows, for loading before cutover (Task 4 refuses them to v2 owners).
- **Owners** are keyed by recovery email. A token joins an existing v2 owner with the same email only if v1 had verified that email (`recovery_verified = 1`); otherwise it is not created, and a pre-check counts these. A recovery email on a reserved domain (`ownerEmailProblem`) is migrated but noted (`notes.recovery_email_reserved`): v2 never mails it. Migrated owners get `full_tokens_allowed = 1`.
- **Collisions fail.** Inbox inserts use `ON CONFLICT(id) DO NOTHING`, which covers only their own id, so an address v2 already gave someone else aborts on `UNIQUE(address)` instead of being skipped. Read-only pre-checks (`precheck`) count those collisions and the unverified joins before anything is applied.
- **Re-runs refresh v1's side.** Tokens upsert `token_hash`, `v1_plan` and `send_quota_daily`, and webhooks `url` and `secret`, unless v2 changed the row (`v2_changed_at`) or revoked the token; webhooks need a live token and no `webhook` tombstone. Deletions in v2 (`v1_deletions`) are never undone.
- **Threads and search** come from v1's own `Message-ID`/`In-Reply-To` (so a conversation spanning cutover stays one thread) and its `body_text` (`search_text`). Sent mail carries `owner_id`.
- **Redaction** (staging) keeps shape and sizes, and replaces addresses, emails, tokens, subjects, bodies, message ids (`message_id_header`, `in_reply_to`, sent `message_id`), sender domains and sites, link hosts and held names with stand-ins that keep only equality.

**Files:**
- Create: `scripts/lib/sql.ts`, `scripts/lib/v1-rows.ts`, `scripts/lib/migrate.ts`, `test/fixtures/v1-rows.ts`, `test/migrate.test.ts`

- [ ] **Step 1: Write the fixtures and failing tests**

```ts
// test/fixtures/v1-rows.ts
// v1 rows as the mapping queries return them. Invented data, shaped like v1's public API.
import type { V1Address, V1Mail, V1Sent, V1Webhook } from "../../scripts/lib/v1-rows.ts";

export const NOW = "2026-12-28T12:00:00.000Z";
export const TOKENS = { alpha: "sm_alpha0000000000000000000000001", beta: "sm_beta00000000000000000000000002", gamma: "sm_gamma0000000000000000000000003" };

export const addresses: V1Address[] = [
  { address: "alpha@shellmail.ai", token: TOKENS.alpha, recovery_email: "Owner@Example.com", plan: "free", created_at: "2026-03-01T00:00:00Z" },
  // Same recovery email: one owner, two Full tokens.
  { address: "beta@shellmail.ai", token: TOKENS.beta, recovery_email: "owner@example.com", plan: "reef", created_at: 1767225600, recovery_verified: 1 },
  { address: "gamma@shellmail.ai", token: TOKENS.gamma, recovery_email: "other@example.org", plan: "shell", created_at: null },
  { address: "Bad+Tag@shellmail.ai", token: "sm_x0000000000000000", recovery_email: "x@example.com", plan: "free", created_at: null },
  { address: "nomail@shellmail.ai", token: "sm_y0000000000000000", recovery_email: "not-an-email", plan: "free", created_at: null },
  { address: "weird@shellmail.ai", token: "sm_z0000000000000000", recovery_email: "w@example.com", plan: "platinum", created_at: null },
];

const astral = "😀".repeat(25_000); // 25,000 code points, 50,000 UTF-16 units: two chunks
export const mail: V1Mail[] = [
  { id: "m1", address: "alpha@shellmail.ai", from_addr: "noreply@GitHub.com", from_name: "GitHub", subject: "Your code", body_text: "Your code is 482913", body_html: "<p>Your code is 482913</p>", received_at: "2026-12-27T10:00:00Z", is_read: 1, is_archived: 0, otp_code: "482913", otp_link: "https://github.com/verify?t=1", message_id: "<m1@github.com>", in_reply_to: null },
  { id: "m2", address: "alpha@shellmail.ai", from_addr: "friend@example.net", from_name: null, subject: "Long", body_text: astral, body_html: null, received_at: 1798452000000, is_read: 0, is_archived: 1, otp_code: null, otp_link: null, message_id: null, in_reply_to: null },
  { id: "m3", address: "alpha@shellmail.ai", from_addr: "old@example.net", from_name: null, subject: "Too old", body_text: "x", body_html: null, received_at: "2026-12-01T00:00:00Z", is_read: 0, is_archived: 0, otp_code: null, otp_link: null, message_id: null, in_reply_to: null },
  { id: "m4", address: "ghost@shellmail.ai", from_addr: "a@b.com", from_name: null, subject: "No address", body_text: "x", body_html: null, received_at: "2026-12-27T00:00:00Z", is_read: 0, is_archived: 0, otp_code: null, otp_link: null, message_id: null, in_reply_to: null },
];

export const sent: V1Sent[] = [
  { id: "s1", address: "beta@shellmail.ai", to_addr: "user@example.com", subject: "Hello", body_text: "Hi", body_html: null, sent_at: "2026-12-28T11:00:00Z", message_id: "<s1@shellmail.ai>" },
];

export const webhooks: V1Webhook[] = [
  { address: "beta@shellmail.ai", url: "https://hooks.example.com/beta", secret: "whsec_beta" },
  { address: "gamma@shellmail.ai", url: "http://insecure.example.com/x", secret: "s" },
];
```

```ts
// test/migrate.test.ts
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildImport } from "../scripts/lib/migrate";
import { literal, render, type Stmt } from "../scripts/lib/sql";
import { checkMapping } from "../scripts/lib/v1-rows";
import { sha256Hex } from "../src/lib/crypto";
import { call, signup } from "./helpers";
import { NOW, TOKENS, addresses, mail, sent, webhooks } from "./fixtures/v1-rows";

const apply = (statements: Stmt[]) => env.DB.batch(statements.map((s) => env.DB.prepare(s.sql).bind(...s.params)));
const migrate = (o: { redact?: boolean; format?: "plaintext" | "sha256_hex"; rows?: typeof addresses; hooks?: typeof webhooks; namesOnly?: boolean } = {}) =>
  buildImport(
    { addresses: o.rows ?? addresses, mail, sent, webhooks: o.hooks ?? webhooks, held_names: [{ local: "held-name" }] },
    { token_format: o.format ?? "plaintext" },
    { domain: "shellmail.test", now: NOW, redact: o.redact, namesOnly: o.namesOnly },
  );
// Each pre-check returns one row { check_name, n }.
const precheck = async (stmts: Stmt[]) =>
  Object.fromEntries(await Promise.all(stmts.map(async (s) => {
    const row = (await env.DB.prepare(s.sql).bind(...s.params).first<{ check_name: string; n: number }>())!;
    return [row.check_name, row.n];
  })));
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
const TABLES = ["owners", "tokens", "inboxes", "messages", "extractions", "v1_bodies", "search_text", "sent_messages", "webhooks", "v1_reserved_names"];
const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count(t)])));

describe("buildImport", () => {
  it("makes one owner per recovery email and a Full token with its plan's quota per address", async () => {
    const { statements, report } = await migrate();
    await apply(statements);
    expect(report).toMatchObject({ addresses: 4, owners: 3, plans: { free: 2, reef: 1, shell: 1 }, mail: 2, sent: 1, webhooks: 1, reserved_names: 6 });
    expect(report.notes).toEqual({ recovery_unverified: 3 });
    expect(report.skipped).toEqual({
      address_unsupported: 1, recovery_email_invalid: 1, plan_unknown_used_free: 1,
      mail_older_than_ttl: 1, mail_without_address: 1, webhook_url_refused: 1,
    });
    const tokens = (await env.DB.prepare("SELECT t.label, t.profile, t.send_quota_daily, t.v1_plan, o.email FROM tokens t JOIN owners o ON o.id = t.owner_id ORDER BY t.label").all()).results;
    expect(tokens).toEqual([
      { label: "alpha@shellmail.test", profile: "full", send_quota_daily: 10, v1_plan: "free", email: "owner@example.com" },
      { label: "beta@shellmail.test", profile: "full", send_quota_daily: 100, v1_plan: "reef", email: "owner@example.com" },
      { label: "gamma@shellmail.test", profile: "full", send_quota_daily: 50, v1_plan: "shell", email: "other@example.org" },
      { label: "weird@shellmail.test", profile: "full", send_quota_daily: 10, v1_plan: "free", email: "w@example.com" },
    ]);
    const inbox = await env.DB.prepare("SELECT keep, expires_at, origin, message_ttl_days FROM inboxes WHERE address = 'beta@shellmail.test'").first();
    expect(inbox).toEqual({ keep: 1, expires_at: null, origin: "v1", message_ttl_days: 7 });
  });

  it("lets migrated tokens work on the v1 paths, with the mail as v1 had it", async () => {
    await apply((await migrate()).statements);
    const list = await call("GET", "/api/mail?archived=true", { token: TOKENS.alpha });
    expect(list.json.emails).toMatchObject([{ subject: "Long", is_read: false, is_archived: true }]);
    const inbox = (await call("GET", "/api/mail", { token: TOKENS.alpha })).json.emails;
    expect(inbox).toMatchObject([{ from_addr: "noreply@github.com", otp_code: "482913", otp_link: "https://github.com/verify?t=1", is_read: true, sender_verified: false, flags: ["migrated", "sender_unverified"] }]);
    const long = await call("GET", `/api/mail/${list.json.emails[0].id}`, { token: TOKENS.alpha });
    expect(long.json.body_text).toBe(mail[1]!.body_text); // reassembled from two chunks
    expect((await call("GET", "/api/mail/otp", { token: TOKENS.alpha })).json).toMatchObject({ found: true, code: "482913" });
    expect((await call("GET", "/api/webhook", { token: TOKENS.beta })).json.url).toBe("https://hooks.example.com/beta");
    expect((await call("GET", "/api/mail/sent", { token: TOKENS.beta })).json.sent_count).toBe(1);
    // A sent message from an hour ago counts against today's quota.
    expect((await call("GET", "/api/auth/status", { token: TOKENS.beta })).json).toMatchObject({ plan: "reef", daily_limit: 100, sent_today: 1 });
  });

  it("never shows migrated mail through the Sandbox view: its senders are unverified", async () => {
    await apply((await migrate()).statements);
    const inbox = await env.DB.prepare("SELECT id FROM inboxes WHERE address = 'alpha@shellmail.test'").first<{ id: string }>();
    const r = await call("GET", `/v2/inboxes/${inbox!.id}/code?wait=0`, { token: TOKENS.alpha });
    expect(r.json.error).toBe("ignored_unverified");
    expect(r.text).not.toContain("482913");
  });

  it("can run again: nothing doubles, and nothing users changed in v2 comes back", async () => {
    await apply((await migrate()).statements);
    const before = await counts();
    // In v2 since: alpha deleted one message and recovered a new token; gamma deleted its address.
    const alpha = (await call("GET", "/api/mail", { token: TOKENS.alpha })).json.emails[0].id;
    await call("DELETE", `/api/mail/${alpha}`, { token: TOKENS.alpha });
    await call("DELETE", "/api/addresses/me", { token: TOKENS.gamma });
    await apply((await migrate()).statements);
    const after = await counts();
    expect(after).toEqual({ ...before, messages: before.messages - 1, extractions: before.extractions - 2, v1_bodies: before.v1_bodies - 1, search_text: before.search_text - 1 });
    expect((await call("GET", "/api/mail", { token: TOKENS.gamma })).status).toBe(401);
    const long = (await env.DB.prepare("SELECT length(body_text) AS n FROM v1_bodies").first<{ n: number }>())!.n;
    expect(long).toBe(25_000);
  });

  it("joins a v2 owner with the same email only when v1 had verified it, and pre-checks count the rest", async () => {
    const { owner_key } = await signup("owner@example.com");
    const built = await migrate();
    // alpha's recovery email (unverified in v1) belongs to a v2 owner now: not joined.
    expect(await precheck(built.precheck)).toEqual({ address_conflicts_1: 0, unverified_joins_1: 1 });
    await apply(built.statements);
    const labels = (await call("GET", "/v2/tokens", { token: owner_key })).json.tokens.map((t: any) => t.label).sort();
    expect(labels).toEqual(["beta@shellmail.test", "default"]);
    expect((await call("GET", "/api/mail", { token: TOKENS.alpha })).status).toBe(401);
    // Its name stays held for the owner's decision.
    expect(await env.DB.prepare("SELECT reason FROM v1_reserved_names WHERE local = 'alpha'").first()).toEqual({ reason: "v1_live" });
  });

  it("fails, never skips, when v2 already gave one of the addresses to someone else", async () => {
    await signup("someone@example.com");
    const owner = (await env.DB.prepare("SELECT id FROM owners WHERE email = 'someone@example.com'").first<{ id: string }>())!.id;
    await env.DB.prepare("INSERT INTO inboxes (id, owner_id, address, keep, created_at) VALUES ('ibx_taken', ?, 'beta@shellmail.test', 1, ?)").bind(owner, NOW).run();
    const built = await migrate();
    expect((await precheck(built.precheck)).address_conflicts_1).toBe(1);
    await expect(apply(built.statements)).rejects.toThrow(/UNIQUE constraint failed: inboxes.address/);
  });

  it("holds every v1 name, live or held, so no one can choose it in v2", async () => {
    const built = await migrate({ namesOnly: true });
    expect(built.statements.every((st) => st.sql.startsWith("INSERT OR IGNORE INTO v1_reserved_names"))).toBe(true);
    await apply(built.statements);
    const held = (await env.DB.prepare("SELECT local, reason FROM v1_reserved_names ORDER BY local").all()).results;
    expect(held).toEqual([
      { local: "alpha", reason: "v1_live" }, { local: "beta", reason: "v1_live" }, { local: "gamma", reason: "v1_live" },
      { local: "held-name", reason: "v1_held" }, { local: "nomail", reason: "v1_live" }, { local: "weird", reason: "v1_live" },
    ]);
    const { owner_key } = await signup("new@example.com");
    await env.DB.prepare("UPDATE owners SET full_tokens_allowed = 1").run();
    for (const name of ["held-name", "nomail"]) {
      expect((await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full", address: name } })).json.error).toBe("address_taken");
    }
    expect((await call("POST", "/v2/tokens", { token: owner_key, body: { profile: "full", address: "fresh-name" } })).status).toBe(201);
  });

  it("notes, and still migrates, an address whose recovery email is on a ShellMail domain", async () => {
    const rows = [{ ...addresses[0]!, recovery_email: "agent@shellmail.test" }];
    const { report, statements } = await migrate({ rows });
    expect(report.notes).toMatchObject({ recovery_email_reserved: 1 });
    await apply(statements);
    expect((await call("GET", "/api/mail", { token: TOKENS.alpha })).status).toBe(200);
  });

  it("on a re-run takes v1's newer token, plan and webhook, unless v2 changed them since", async () => {
    await apply((await migrate()).statements);
    // In v1 between the two runs: beta recovered a new token and moved its webhook.
    const beta2 = "sm_beta2222222222222222222222222";
    const rows = addresses.map((a) => (a.address.startsWith("beta@") ? { ...a, token: beta2 } : a));
    const hooks = webhooks.map((w) => (w.address.startsWith("beta@") ? { ...w, url: "https://hooks.example.com/beta-2" } : w));
    await apply((await migrate({ rows, hooks })).statements);
    expect((await call("GET", "/api/mail", { token: TOKENS.beta })).status).toBe(401);
    expect((await call("GET", "/api/webhook", { token: beta2 })).json.url).toBe("https://hooks.example.com/beta-2");
    // Then the user changed the webhook in v2: a third run leaves it alone.
    await call("PUT", "/api/webhook", { token: beta2, body: { url: "https://mine.example.com/hook" } });
    await apply((await migrate({ rows })).statements);
    expect((await call("GET", "/api/webhook", { token: beta2 })).json.url).toBe("https://mine.example.com/hook");
  });

  it("accepts tokens v1 kept as SHA-256 hex", async () => {
    const rows = await Promise.all(addresses.slice(0, 1).map(async (a) => ({ ...a, token: await sha256Hex(a.token) })));
    await apply((await migrate({ format: "sha256_hex", rows })).statements);
    expect((await call("GET", "/api/mail", { token: TOKENS.alpha })).status).toBe(200);
  });

  it("redacts for staging: no address, email, token, subject or body survives", async () => {
    const { statements } = await migrate({ redact: true });
    await apply(statements);
    const dump = JSON.stringify(await Promise.all(TABLES.map((t) => env.DB.prepare(`SELECT * FROM ${t}`).all())));
    const forbidden = [
      "alpha", "beta", "gamma", "Owner@", "owner@example.com", "Your code", "482913", "hooks.example.com", "user@example.com", "friend@", "😀",
      // Headers and domains: message ids, sender domains and sites, link hosts.
      "<m1@github.com>", "m1@github", "s1@shellmail", "github.com", "GitHub", "example.net", "verify?t=1",
    ];
    for (const secret of forbidden) {
      expect(dump, secret).not.toContain(secret);
    }
    for (const t of Object.values(TOKENS)) expect((await call("GET", "/api/mail", { token: t })).status).toBe(401);
    // Same shape: owners grouped, sizes kept.
    expect(await counts()).toMatchObject({ owners: 3, tokens: 4, messages: 2 });
    expect((await env.DB.prepare("SELECT MAX(length(body_text)) AS n FROM v1_bodies").first<{ n: number }>())!.n).toBe(25_000);
  });
});

describe("sql rendering", () => {
  it("quotes values and checks the placeholder count", () => {
    expect(literal("it's")).toBe("'it''s'");
    expect(literal(null)).toBe("NULL");
    expect(literal("a\0b")).toBe("'ab'");
    expect(render({ sql: "INSERT INTO t VALUES (?, ?)", params: ["x", 1] })).toBe("INSERT INTO t VALUES ('x', 1);");
    expect(() => render({ sql: "SELECT ?", params: [] })).toThrow();
    expect(() => render({ sql: "SELECT 1", params: [1] })).toThrow();
  });

  it("keeps every statement under D1's 100 KB limit", async () => {
    const { statements } = await migrate();
    for (const s of statements) expect(new TextEncoder().encode(render(s)).byteLength).toBeLessThan(100_000);
  });
});

describe("checkMapping", () => {
  it("accepts only single SELECTs and a known token format", () => {
    expect(() => checkMapping({ token_format: "bcrypt", queries: { addresses: "SELECT 1" } })).toThrow();
    expect(() => checkMapping({ token_format: "plaintext", queries: { addresses: "DELETE FROM x" } })).toThrow();
    expect(() => checkMapping({ token_format: "plaintext", queries: { addresses: "SELECT 1; DROP TABLE x" } })).toThrow();
    expect(checkMapping({ token_format: "plaintext", queries: { addresses: "SELECT 1" } }).token_format).toBe("plaintext");
  });
});
```

Run: `npx vitest run test/migrate.test.ts`
Expected: FAIL, `scripts/lib/migrate` not found.

- [ ] **Step 2: Implement**

```ts
// scripts/lib/sql.ts
// Statements are built with ? placeholders, so tests can run them through D1's bind, and rendered to literal
// SQL only for the .sql file an operator applies with `wrangler d1 execute --file`.
export type Param = string | number | null;
export interface Stmt {
  sql: string;
  params: Param[];
}

export const stmt = (sql: string, ...params: Param[]): Stmt => ({ sql, params });

export function literal(v: Param): string {
  if (v === null) return "NULL";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("non-finite number in SQL");
    return String(v);
  }
  // NUL cannot be stored in a SQLite text literal; nothing we copy needs it.
  return `'${v.replace(/\0/g, "").replace(/'/g, "''")}'`;
}

// Our templates never contain a literal "?" or a quoted string with one, so every "?" is a placeholder.
export function render(s: Stmt): string {
  let i = 0;
  const out = s.sql.replace(/\?/g, () => {
    if (i >= s.params.length) throw new Error(`too few params for: ${s.sql}`);
    return literal(s.params[i++]!);
  });
  if (i !== s.params.length) throw new Error(`too many params for: ${s.sql}`);
  return `${out};`;
}

// D1 refuses statements over 100 KB. A text value is split into pieces of at most this many code points
// (4 bytes each at most, so under 80 KB), appended one statement at a time.
export const CHUNK_CODE_POINTS = 20_000;

export function chunks(text: string): string[] {
  const points = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < points.length; i += CHUNK_CODE_POINTS) out.push(points.slice(i, i + CHUNK_CODE_POINTS).join(""));
  return out.length ? out : [""];
}
```

```ts
// scripts/lib/v1-rows.ts
// The rows the migration reads from a copy of v1's database. v1's own tables are not known to this code: the
// operator writes one SELECT per kind (scripts/v1-mapping.example.json) that returns these columns, after
// reading v1's schema (docs/migration.md, step 1). Only the column names here are fixed.
export interface V1Address {
  address: string; // local@domain, as v1 stored it
  token: string; // as v1 stored it: see Mapping.token_format
  recovery_email: string;
  plan: string | null; // 'free', 'shell' or 'reef'
  created_at: string | number | null;
  recovery_verified?: number | null; // 1 if v1 recorded a verified recovery email
  synthetic?: boolean; // the CLI's --test-address: invented, so kept as is even under --redact
}

export interface V1Mail {
  id: string;
  address: string;
  from_addr: string | null;
  from_name: string | null;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  received_at: string | number | null;
  is_read: number | null;
  is_archived: number | null;
  otp_code: string | null;
  otp_link: string | null;
  message_id: string | null;
  in_reply_to: string | null;
}

export interface V1Sent {
  id: string;
  address: string;
  to_addr: string;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  sent_at: string | number | null;
  message_id: string | null;
}

export interface V1Webhook {
  address: string;
  url: string;
  secret: string | null;
}

// A local part v1 still holds for its old owner (v1 held a deleted address's name 14 days).
export interface V1HeldName {
  local: string;
}

export interface Mapping {
  // How v1 kept tokens: the token itself, or the hex SHA-256 of it. Anything else stops the migration
  // (docs/migration.md, "Token storage").
  token_format: "plaintext" | "sha256_hex";
  queries: { addresses: string; mail?: string; sent?: string; webhooks?: string; held_names?: string };
  // Statements for the rollback export (scripts/export-back.mjs), with :named parameters. disable_token stops
  // a v1 token v2 had revoked, replaced or lowered, so a rollback cannot revive it (:address).
  export_back?: { mail_insert: string; sent_insert?: string; delete_mail?: string; delete_address?: string; disable_token?: string; delete_webhook?: string };
}

export function checkMapping(m: unknown): Mapping {
  const x = m as Mapping;
  if (!x || (x.token_format !== "plaintext" && x.token_format !== "sha256_hex")) throw new Error("mapping.token_format must be plaintext or sha256_hex");
  if (typeof x.queries?.addresses !== "string") throw new Error("mapping.queries.addresses is required");
  for (const [k, q] of Object.entries(x.queries)) {
    if (!/^\s*select\b/i.test(q) || /;\s*\S/.test(q)) throw new Error(`mapping.queries.${k} must be a single SELECT`);
  }
  return x;
}
```

```ts
// scripts/lib/migrate.ts
// v1 rows -> v2 statements. Pure: no I/O, so it runs the same under Vitest and in scripts/migrate-v1.mjs.
// Every id is derived from v1's data, so running it again (the delta after cutover) adds what is new and
// refreshes what v1 changed, but never what users changed in v2 since (v2_changed_at, tombstones).
// A collision with data v2 made itself (an address or token hash already taken) is a hard failure: the
// statement aborts the run instead of being skipped. buildImport also returns read-only pre-checks that
// count such collisions before anything is applied.
import { randomString, sha256B32, sha256Hex, stableId } from "../../src/lib/crypto.ts";
import { baseDomain, domainOf } from "../../src/lib/domains.ts";
import { ownerEmailProblem } from "../../src/lib/owner-email.ts";
import { threadIdOf } from "../../src/lib/threads.ts";
import { webhookUrlProblem } from "../../src/lib/webhook-url.ts";
import { PLAN_QUOTAS } from "../../src/outbound.ts";
import { chunks, stmt, type Stmt } from "./sql.ts";
import type { Mapping, V1Address, V1HeldName, V1Mail, V1Sent, V1Webhook } from "./v1-rows.ts";

export interface MigrateOptions {
  domain: string; // the v2 service domain; each address keeps its local part
  now: string;
  mailDays?: number; // mail older than this is not copied (v1 kept 7 days); default 7
  redact?: boolean; // for staging: no personal data, same shape and sizes
  reservedEmailDomains?: string; // the Worker's RESERVED_EMAIL_DOMAINS
  namesOnly?: boolean; // only the reserved names (loaded before cutover)
}

export interface Report {
  addresses: number;
  owners: number;
  plans: Record<string, number>;
  mail: number;
  sent: number;
  webhooks: number;
  reserved_names: number;
  chunked_bodies: number;
  skipped: Record<string, number>;
  // Migrated, but someone must act: counts only.
  notes: Record<string, number>;
}

export const V1_MESSAGE_TTL_DAYS = 7;
const LOCAL = /^[a-z0-9._-]{1,64}$/;
const TOKEN_FORMS = { plaintext: /^sm_\S{8,200}$/, sha256_hex: /^[0-9a-f]{64}$/ } as const;
const SEARCH_TEXT_CHARS = 20_000;
// Values per pre-check statement: keeps each well under D1's 100 KB statement limit.
const PRECHECK_BATCH = 500;

function isoOf(v: string | number | null | undefined): string | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  // Unix seconds or milliseconds; otherwise a date string.
  const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// Replaces every character but whitespace, so redacted bodies keep their size and line structure.
const blank = (s: string | null) => (s === null ? null : Array.from(s, (ch) => (/\s/.test(ch) ? ch : "x")).join(""));
// A stand-in that keeps equality (same input, same output) and nothing else.
const hashed = async (prefix: string, v: string) => `${prefix}-${await sha256B32(`redact:${v}`, 12)}`;
const redactId = async (id: string | null) => (id ? `<${await hashed("m", id.toLowerCase())}@redacted.invalid>` : null);
const redactDomain = async (d: string | null) => (d ? `${await hashed("d", d)}.invalid` : null);

const batches = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / PRECHECK_BATCH) }, (_, i) => xs.slice(i * PRECHECK_BATCH, (i + 1) * PRECHECK_BATCH));

export async function buildImport(
  input: { addresses: V1Address[]; mail?: V1Mail[]; sent?: V1Sent[]; webhooks?: V1Webhook[]; held_names?: V1HeldName[] },
  mapping: Pick<Mapping, "token_format">,
  opts: MigrateOptions,
): Promise<{ statements: Stmt[]; precheck: Stmt[]; report: Report }> {
  const out: Stmt[] = [];
  const report: Report = { addresses: 0, owners: 0, plans: {}, mail: 0, sent: 0, webhooks: 0, reserved_names: 0, chunked_bodies: 0, skipped: {}, notes: {} };
  const skip = (why: string) => (report.skipped[why] = (report.skipped[why] ?? 0) + 1);
  const note = (why: string) => (report.notes[why] = (report.notes[why] ?? 0) + 1);
  const owners = new Map<string, string>(); // v1 recovery email -> v2 owner email
  const inboxes = new Map<string, string>(); // v1 address -> inbox id
  const names = new Set<string>();
  const ours = { addresses: [] as string[], inboxIds: [] as string[], unverified: [] as { email: string; ownerId: string }[] };
  const mailCutoff = new Date(Date.parse(opts.now) - (opts.mailDays ?? V1_MESSAGE_TTL_DAYS) * 86_400_000).toISOString();
  const reserve = (local: string, reason: string) => {
    if (names.has(local)) return;
    names.add(local);
    out.push(stmt("INSERT OR IGNORE INTO v1_reserved_names (local, reason) VALUES (?, ?)", local, reason));
    report.reserved_names++;
  };

  for (const [n, a] of input.addresses.entries()) {
    const v1Address = a.address.trim().toLowerCase();
    const local = v1Address.slice(0, v1Address.lastIndexOf("@"));
    const recovery = a.recovery_email.trim().toLowerCase();
    if (!LOCAL.test(local)) { skip("address_unsupported"); continue; }
    // Every v1 name is held, migrated or not, so no one else can take it in v2.
    const redact = opts.redact && !a.synthetic;
    reserve(redact ? `user-${n + 1}` : local, "v1_live");
    if (opts.namesOnly) continue;
    const emailProblem = ownerEmailProblem(recovery, { DOMAIN: opts.domain, RESERVED_EMAIL_DOMAINS: opts.reservedEmailDomains });
    if (emailProblem === "invalid") { skip("recovery_email_invalid"); continue; }
    // Migrated, so the token keeps working; but no owner key or recovery mail is ever sent there.
    if (emailProblem === "reserved") note("recovery_email_reserved");
    if (!TOKEN_FORMS[mapping.token_format].test(a.token)) { skip("token_unrecognized"); continue; }
    if (inboxes.has(v1Address)) { skip("address_duplicate"); continue; }

    if (!owners.has(recovery)) owners.set(recovery, redact ? `owner-${owners.size + 1}@example.invalid` : recovery);
    const email = owners.get(recovery)!;
    const address = `${redact ? `user-${n + 1}` : local}@${opts.domain}`;
    const plan = a.plan && PLAN_QUOTAS[a.plan] !== undefined ? a.plan : "free";
    if (plan !== a.plan) skip("plan_unknown_used_free");
    const created = isoOf(a.created_at) ?? opts.now;
    const verified = a.recovery_verified ? 1 : 0;
    if (!verified) note("recovery_unverified");
    // Redacted: a token nobody knows, so staging accepts none of v1's.
    const tokenHash = redact ? await sha256Hex(`sm_${randomString(32)}`) : mapping.token_format === "plaintext" ? await sha256Hex(a.token) : a.token;
    const ownerId = await stableId("own", email);
    const tokenId = await stableId("tok", v1Address);
    const inboxId = await stableId("ibx", v1Address);
    inboxes.set(v1Address, inboxId);
    ours.addresses.push(address);
    ours.inboxIds.push(inboxId);
    if (!verified) ours.unverified.push({ email, ownerId });

    out.push(
      // An owner who already signed up to v2 with this email keeps their row.
      stmt(
        "INSERT OR IGNORE INTO owners (id, email, email_verified_at, owner_key_hash, created_at, full_tokens_allowed) VALUES (?, ?, ?, ?, ?, 1)",
        ownerId, email, verified ? created : null, `unset:${ownerId}`, created,
      ),
      // Joined to an existing v2 owner only when v1 had verified the recovery email; otherwise the token is
      // not created (a pre-check counts these) and the address waits for the owner's decision.
      // Re-run: v1's newer token hash and plan win, unless v2 changed or revoked the token since.
      stmt(
        "INSERT INTO tokens (id, owner_id, token_hash, hash_scheme, profile, send_quota_daily, v1_plan, label, created_at) " +
          "SELECT ?, o.id, ?, 'sha256', 'full', ?, ?, ?, ? FROM owners o WHERE o.email = ? AND (o.id = ? OR ? = 1) " +
          "ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash, v1_plan = excluded.v1_plan, send_quota_daily = excluded.send_quota_daily " +
          "WHERE tokens.v2_changed_at IS NULL AND tokens.revoked_at IS NULL",
        tokenId, tokenHash, PLAN_QUOTAS[plan]!, plan, address, created, email, ownerId, verified,
      ),
      // Only DO NOTHING on this id: an address v2 gave someone else fails the run (UNIQUE inboxes.address).
      stmt(
        "INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, expires_at, created_at, origin, message_ttl_days) " +
          "SELECT ?, t.owner_id, t.id, ?, 1, NULL, ?, 'v1', ? FROM tokens t WHERE t.id = ? " +
          "AND NOT EXISTS (SELECT 1 FROM v1_deletions d WHERE d.kind = 'address' AND d.ref = ?) ON CONFLICT(id) DO NOTHING",
        inboxId, address, created, V1_MESSAGE_TTL_DAYS, tokenId, address,
      ),
    );
    report.addresses++;
    report.plans[plan] = (report.plans[plan] ?? 0) + 1;
  }
  report.owners = owners.size;
  for (const h of input.held_names ?? []) {
    const local = h.local.trim().toLowerCase();
    if (LOCAL.test(local)) reserve(opts.redact ? await hashed("held", local) : local, "v1_held");
  }

  // Read-only: each returns one count, and each must be 0 before the import is applied.
  const precheck: Stmt[] = [];
  for (const [i, group] of batches(ours.addresses.map((a, j) => [a, ours.inboxIds[j]!] as const)).entries()) {
    precheck.push(stmt(
      `SELECT 'address_conflicts_${i + 1}' AS check_name, COUNT(*) AS n FROM inboxes WHERE address IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))`,
      JSON.stringify(group.map((g) => g[0])), JSON.stringify(group.map((g) => g[1])),
    ));
  }
  for (const [i, group] of batches(ours.unverified).entries()) {
    precheck.push(stmt(
      `SELECT 'unverified_joins_${i + 1}' AS check_name, COUNT(*) AS n FROM owners WHERE email IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))`,
      JSON.stringify(group.map((g) => g.email)), JSON.stringify(group.map((g) => g.ownerId)),
    ));
  }
  if (opts.namesOnly) return { statements: out, precheck: [], report };

  // Copied only into an inbox that is still live: an address deleted in v2 stays deleted.
  const LIVE = "FROM inboxes i WHERE i.id = ? AND i.deleted_at IS NULL";
  for (const [n, m] of (input.mail ?? []).entries()) {
    const inboxId = inboxes.get(m.address.trim().toLowerCase());
    const received = isoOf(m.received_at);
    if (!inboxId) { skip("mail_without_address"); continue; }
    if (!received) { skip("mail_bad_date"); continue; }
    if (received < mailCutoff) { skip("mail_older_than_ttl"); continue; }
    const id = await stableId("em", m.id);
    const realDomain = m.from_addr ? domainOf(m.from_addr.toLowerCase()) : null;
    const senderDomain = opts.redact ? await redactDomain(realDomain) : realDomain;
    const from = opts.redact ? (m.from_addr ? `sender@${senderDomain ?? "example.invalid"}` : null) : m.from_addr?.toLowerCase() ?? null;
    // From v1's own headers, so a reply that arrives after cutover joins the same conversation.
    const threadId = await threadIdOf({ inReplyTo: m.in_reply_to, messageId: m.message_id }, id);
    const site = senderDomain && (opts.redact ? senderDomain : baseDomain(senderDomain));
    out.push(
      stmt(
        "INSERT OR IGNORE INTO messages (id, inbox_id, received_at, from_address, from_name, subject, message_id_header, in_reply_to, thread_id, " +
          "sender_domain, sender_site, sender_verified, flags_json, body_retained, read_at, archived_at) " +
          `SELECT ?, i.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '["migrated","sender_unverified"]', 0, ?, ? ${LIVE} ` +
          // Nor does a message the user deleted in v2.
          "AND NOT EXISTS (SELECT 1 FROM v1_deletions d WHERE d.kind = 'mail' AND d.ref = ?)",
        id, received, from, opts.redact ? (m.from_name ? "Sender" : null) : m.from_name, opts.redact ? `Subject ${n + 1}` : m.subject,
        opts.redact ? await redactId(m.message_id) : m.message_id, opts.redact ? await redactId(m.in_reply_to) : m.in_reply_to,
        threadId, senderDomain, site, m.is_read ? received : null, m.is_archived ? received : null, inboxId, m.id,
      ),
    );
    const code = m.otp_code && (opts.redact ? m.otp_code.replace(/\d/g, "0") : m.otp_code);
    if (code) out.push(stmt("INSERT OR IGNORE INTO extractions (id, message_id, kind, value, rank) SELECT ?, m.id, 'code', ?, 1 FROM messages m WHERE m.id = ?", await stableId("ex", `${m.id}:code`), code, id));
    if (m.otp_link) {
      let host: string | null = null;
      try { host = new URL(m.otp_link).hostname; } catch { /* not a URL: no link */ }
      if (host && opts.redact) host = await redactDomain(host);
      const link = host && (opts.redact ? `https://${host}/redacted` : m.otp_link);
      if (link) out.push(stmt("INSERT OR IGNORE INTO extractions (id, message_id, kind, value, host, rank) SELECT ?, m.id, 'link', ?, ?, 1 FROM messages m WHERE m.id = ?", await stableId("ex", `${m.id}:link`), link, host, id));
    }
    // Bodies longer than one statement allows are appended piece by piece. Each piece applies only while the
    // stored text has exactly the length before it, so a second run appends nothing.
    const bodyText = opts.redact ? blank(m.body_text) : m.body_text;
    const text = chunks(bodyText ?? "");
    const html = chunks((opts.redact ? blank(m.body_html) : m.body_html) ?? "");
    out.push(stmt("INSERT OR IGNORE INTO v1_bodies (message_id, v1_id, body_text, body_html) SELECT m.id, ?, ?, ? FROM messages m WHERE m.id = ?", m.id, m.body_text === null ? null : text[0]!, m.body_html === null ? null : html[0]!, id));
    for (const [column, parts, present] of [["body_text", text, m.body_text !== null], ["body_html", html, m.body_html !== null]] as const) {
      if (!present) continue;
      let length = Array.from(parts[0]!).length;
      for (const part of parts.slice(1)) {
        out.push(stmt(`UPDATE v1_bodies SET ${column} = ${column} || ? WHERE message_id = ? AND length(${column}) = ?`, part, id, length));
        length += Array.from(part).length;
      }
    }
    // v1's search matched bodies: the text part, capped like inbound mail's (src/inbound/handler.ts).
    const searchable = Array.from((bodyText ?? "").toLowerCase()).slice(0, SEARCH_TEXT_CHARS).join("");
    if (searchable.trim()) {
      out.push(...chunks(searchable).map((part, i, all) =>
        i === 0
          ? stmt("INSERT OR IGNORE INTO search_text (message_id, body) SELECT m.id, ? FROM messages m WHERE m.id = ?", part, id)
          : stmt("UPDATE search_text SET body = body || ? WHERE message_id = ? AND length(body) = ?", part, id, Array.from(all.slice(0, i).join("")).length),
      ));
    }
    if (text.length > 1 || html.length > 1) report.chunked_bodies++;
    report.mail++;
  }

  for (const [n, s] of (input.sent ?? []).entries()) {
    const inboxId = inboxes.get(s.address.trim().toLowerCase());
    const sentAt = isoOf(s.sent_at);
    if (!inboxId) { skip("sent_without_address"); continue; }
    if (!sentAt || sentAt < mailCutoff) { skip("sent_older_than_ttl"); continue; }
    const id = await stableId("snt", s.id);
    const messageId = s.message_id ?? `<${id}@${opts.domain}>`;
    out.push(
      stmt(
        "INSERT OR IGNORE INTO sent_messages (id, token_id, owner_id, inbox_id, to_address, subject, body_text, body_html, message_id_header, thread_id, status, created_at) " +
          `SELECT ?, i.assigned_token, i.owner_id, i.id, ?, ?, ?, ?, ?, ?, 'sent', ? ${LIVE} AND i.assigned_token IS NOT NULL`,
        id, opts.redact ? "recipient@example.invalid" : s.to_addr, opts.redact ? `Sent ${n + 1}` : s.subject ?? "",
        opts.redact ? blank(s.body_text) : s.body_text, opts.redact ? blank(s.body_html) : s.body_html,
        opts.redact ? (await redactId(messageId))! : messageId, await threadIdOf({ messageId }, id), sentAt, inboxId,
      ),
    );
    report.sent++;
  }

  for (const [n, w] of (input.webhooks ?? []).entries()) {
    const address = w.address.trim().toLowerCase();
    const inboxId = inboxes.get(address);
    if (!inboxId) { skip("webhook_without_address"); continue; }
    if (webhookUrlProblem(w.url, opts.domain)) { skip("webhook_url_refused"); continue; }
    const v2Address = opts.redact ? `user-${input.addresses.findIndex((a) => a.address.trim().toLowerCase() === address) + 1}@${opts.domain}` : address.replace(/@.*$/, `@${opts.domain}`);
    out.push(
      stmt(
        // Re-run: v1's newer URL and secret win unless the user changed or deleted the webhook in v2.
        "INSERT INTO webhooks (id, owner_id, token_id, url, secret, format, created_at) " +
          "SELECT ?, i.owner_id, t.id, ?, ?, 'v1', ? FROM inboxes i JOIN tokens t ON t.id = i.assigned_token " +
          "WHERE i.id = ? AND i.deleted_at IS NULL AND t.revoked_at IS NULL " +
          "AND NOT EXISTS (SELECT 1 FROM v1_deletions d WHERE d.kind = 'webhook' AND d.ref = i.address) " +
          "ON CONFLICT(id) DO UPDATE SET url = excluded.url, secret = excluded.secret WHERE webhooks.v2_changed_at IS NULL",
        await stableId("whk", v2Address), opts.redact ? `https://hook-${n + 1}.example.com/hook` : w.url,
        opts.redact || !w.secret ? `whsec_${randomString(32)}` : w.secret, opts.now, inboxId,
      ),
    );
    report.webhooks++;
  }
  return { statements: out, precheck, report };
}
```

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/migrate.test.ts && npm run typecheck`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add scripts/lib/sql.ts scripts/lib/v1-rows.ts scripts/lib/migrate.ts test/fixtures/v1-rows.ts test/migrate.test.ts
git commit -m "feat: idempotent v1 to v2 migration builder: reserved names, pre-checks, hard collisions, redaction

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 15: Migration CLI and the owner's procedure

The CLI refuses real data for any domain but `shellmail.ai` (a staging build must be `--redact`) and refuses `--redact` for `shellmail.ai`. It writes the import, a `<out>.precheck.sql` of read-only counts, and with `--names-only` just the reserved names; all files are mode 0600 and stdout is counts only. `--test-address` adds one synthetic address that redaction leaves as is, so the contract runner has a token on staging.

**Files:**
- Create: `scripts/migrate-v1.mjs`, `scripts/migrate-v1.test.mjs`, `scripts/v1-mapping.example.json`, `docs/migration.md`

- [ ] **Step 1: Write the failing CLI test**

It builds an invented v1 database in a temp directory and spawns the CLI:

```js
// node --test scripts/*.test.mjs (not run by vitest)
// The CLI end to end: an invented v1 database in a temp dir, never a real one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "migrate-v1-"));
const source = join(dir, "v1.sqlite");
const v1 = new DatabaseSync(source);
v1.exec(`
  CREATE TABLE addrs (addr TEXT, token TEXT, recovery TEXT, plan TEXT, created INTEGER);
  INSERT INTO addrs VALUES ('alpha@shellmail.ai', 'sm_alpha0000000000000000000000001', 'owner@example.com', 'free', 1767225600);
  CREATE TABLE held (local TEXT);
  INSERT INTO held VALUES ('was-alpha2');
  CREATE TABLE mail (id TEXT, addr TEXT, subj TEXT, body TEXT, received TEXT);
  INSERT INTO mail VALUES ('m1', 'alpha@shellmail.ai', 'Secret subject', 'Your code is 482913', '${new Date().toISOString()}');
`);
v1.close();
const mapping = join(dir, "mapping.json");
writeFileSync(mapping, JSON.stringify({
  token_format: "plaintext",
  queries: {
    addresses: "SELECT addr AS address, token, recovery AS recovery_email, plan, created AS created_at, 1 AS recovery_verified FROM addrs",
    held_names: "SELECT local FROM held",
    mail: "SELECT id, addr AS address, 'x@github.com' AS from_addr, NULL AS from_name, subj AS subject, body AS body_text, NULL AS body_html, received AS received_at, 0 AS is_read, 0 AS is_archived, NULL AS otp_code, NULL AS otp_link, '<m1@github.com>' AS message_id, NULL AS in_reply_to FROM mail",
  },
}));

const run = (...args) => {
  const out = join(dir, `out-${Math.random().toString(36).slice(2)}.sql`);
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/migrate-v1.mjs", "--source", source, "--mapping", mapping, "--out", out, ...args], { encoding: "utf8" });
  return { ...r, out };
};

test("refuses real data for any domain but shellmail.ai, and redaction for shellmail.ai", () => {
  const staging = run("--domain", "v2test.shellmail.ai");
  assert.notEqual(staging.status, 0);
  assert.match(staging.stderr, /add --redact/);
  const prod = run("--domain", "shellmail.ai", "--redact");
  assert.notEqual(prod.status, 0);
  assert.match(prod.stderr, /--redact is for staging/);
});

test("a redacted staging build carries none of the data, and writes 0600 files with a pre-check", () => {
  const r = run("--domain", "v2test.shellmail.ai", "--redact");
  assert.equal(r.status, 0, r.stderr);
  const sql = readFileSync(r.out, "utf8");
  for (const secret of ["alpha", "owner@example.com", "Secret subject", "482913", "m1@github.com", "github.com", "was-alpha2"]) assert.ok(!sql.includes(secret), secret);
  assert.equal(statSync(r.out).mode & 0o777, 0o600);
  assert.equal(statSync(`${r.out}.precheck.sql`).mode & 0o777, 0o600);
  assert.match(readFileSync(`${r.out}.precheck.sql`, "utf8"), /^SELECT 'address_conflicts_1'/m);
  // stdout is counts only.
  const report = JSON.parse(r.stdout);
  assert.equal(report.addresses, 1);
  assert.ok(!r.stdout.includes("alpha") && !r.stdout.includes("example.com"));
});

test("--names-only writes only the reserved names, live and held", () => {
  const r = run("--domain", "shellmail.ai", "--names-only");
  assert.equal(r.status, 0, r.stderr);
  const lines = readFileSync(r.out, "utf8").trim().split("\n");
  assert.deepEqual(lines, [
    "INSERT OR IGNORE INTO v1_reserved_names (local, reason) VALUES ('alpha', 'v1_live');",
    "INSERT OR IGNORE INTO v1_reserved_names (local, reason) VALUES ('was-alpha2', 'v1_held');",
  ]);
});

test("a staging build with --test-address keeps that one address and prints its token once on stderr", () => {
  const r = run("--domain", "v2test.shellmail.ai", "--redact", "--test-address", "contract-test", "--test-owner", "tester@example.com");
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(r.out, "utf8"), /'contract-test@v2test\.shellmail\.ai'/);
  assert.match(r.stderr, /test address token \(shown once\): sm_/);
  assert.ok(!r.stdout.includes("sm_"));
});
```

Run: `npm run test:scripts`
Expected: FAIL, `scripts/migrate-v1.mjs` not found.

- [ ] **Step 2: Write the CLI and the mapping template**

```js
// scripts/migrate-v1.mjs
// Reads a local copy of v1's database (a SQLite file made from `wrangler d1 export`) and writes the SQL that
// loads it into v2. Never connects to anything: an operator applies the output with `wrangler d1 execute`.
//
//   node --experimental-strip-types --no-warnings scripts/migrate-v1.mjs \
//     --source v1-copy.sqlite --mapping v1-mapping.json --domain v2test.shellmail.ai --out v2-import.sql \
//     [--redact] [--mail-days 7] [--names-only] [--reserved-email-domains a.com,b.com]
//     [--test-address contract-test --test-owner you@example.com]
//
// Real data goes to production only: a build for any other --domain must be --redact, and a --redact build
// for shellmail.ai is refused. --names-only writes just the v1_reserved_names rows (loaded before cutover).
// Besides --out it writes <out>.precheck.sql: read-only counts that must all be 0 before the import is applied.
// Prints a report of counts only. The output file holds token hashes and (unless --redact) mail: it is
// written readable by its owner only, and must be deleted after use (docs/cutover-runbook.md).
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { newSecret } from "../src/lib/crypto.ts";
import { buildImport } from "./lib/migrate.ts";
import { render } from "./lib/sql.ts";
import { checkMapping } from "./lib/v1-rows.ts";

const { values: a } = parseArgs({
  options: {
    source: { type: "string" }, mapping: { type: "string" }, domain: { type: "string" }, out: { type: "string" },
    redact: { type: "boolean", default: false }, "mail-days": { type: "string", default: "7" },
    "names-only": { type: "boolean", default: false }, "reserved-email-domains": { type: "string" },
    "test-address": { type: "string" }, "test-owner": { type: "string" },
  },
});
for (const k of ["source", "mapping", "domain", "out"]) if (!a[k]) throw new Error(`--${k} is required`);
const PRODUCTION_DOMAIN = "shellmail.ai";
if (a.domain === PRODUCTION_DOMAIN && a.redact) throw new Error("--redact is for staging; production keeps the data");
if (a.domain !== PRODUCTION_DOMAIN && !a.redact) throw new Error(`real v1 data goes to ${PRODUCTION_DOMAIN} only: add --redact for --domain ${a.domain}`);
if (a["names-only"] && a["test-address"]) throw new Error("--test-address makes no sense with --names-only");

const mapping = checkMapping(JSON.parse((await import("node:fs")).readFileSync(a.mapping, "utf8")));
const db = new DatabaseSync(a.source, { readOnly: true });
const rows = (q) => (q ? db.prepare(q).all() : []);
const names = a["names-only"];
const input = {
  addresses: rows(mapping.queries.addresses), held_names: rows(mapping.queries.held_names),
  mail: names ? [] : rows(mapping.queries.mail), sent: names ? [] : rows(mapping.queries.sent), webhooks: names ? [] : rows(mapping.queries.webhooks),
};

// A synthetic address to run the contract tests with, so no real user's token is ever needed.
let testToken = null;
if (a["test-address"]) {
  if (!a["test-owner"]) throw new Error("--test-owner is required with --test-address");
  testToken = newSecret("sm");
  const { sha256Hex } = await import("../src/lib/crypto.ts");
  input.addresses.push({
    address: `${a["test-address"]}@${a.domain}`,
    token: mapping.token_format === "plaintext" ? testToken : await sha256Hex(testToken),
    recovery_email: a["test-owner"], plan: "reef", created_at: new Date().toISOString(), recovery_verified: 1, synthetic: true,
  });
}

const { statements, precheck, report } = await buildImport(input, mapping, {
  domain: a.domain, now: new Date().toISOString(), mailDays: Number(a["mail-days"]), redact: a.redact,
  namesOnly: names, reservedEmailDomains: a["reserved-email-domains"],
});
writeFileSync(a.out, statements.map(render).join("\n") + "\n", { mode: 0o600 });
const precheckOut = `${a.out}.precheck.sql`;
if (!names) writeFileSync(precheckOut, precheck.map(render).join("\n") + "\n", { mode: 0o600 });
console.log(JSON.stringify({ ...report, statements: statements.length, out: a.out, ...(!names && { precheck: precheckOut }) }, null, 2));
// stderr, once: the operator copies it into the contract runner and nowhere else.
if (testToken) console.error(`test address token (shown once): ${testToken}`);
```

```json
{
  "_comment": "Copy to v1-mapping.json (git-ignored) and replace each SELECT after reading v1's schema (docs/migration.md, step 1). Each query must return exactly the columns named in scripts/lib/v1-rows.ts. Table and column names below are placeholders, not v1's.",
  "token_format": "sha256_hex",
  "queries": {
    "addresses": "SELECT a.<address_col> AS address, a.<token_col> AS token, a.<recovery_col> AS recovery_email, a.<plan_col> AS plan, a.<created_col> AS created_at, NULL AS recovery_verified FROM <addresses_table> a WHERE a.<deleted_col> IS NULL",
    "mail": "SELECT m.<id> AS id, a.<address_col> AS address, m.<from> AS from_addr, m.<from_name> AS from_name, m.<subject> AS subject, m.<text> AS body_text, m.<html> AS body_html, m.<received> AS received_at, m.<read> AS is_read, m.<archived> AS is_archived, m.<otp> AS otp_code, m.<otp_link> AS otp_link, m.<message_id> AS message_id, m.<in_reply_to> AS in_reply_to FROM <mail_table> m JOIN <addresses_table> a ON a.<id> = m.<address_id>",
    "sent": "SELECT s.<id> AS id, a.<address_col> AS address, s.<to> AS to_addr, s.<subject> AS subject, s.<text> AS body_text, s.<html> AS body_html, s.<sent_at> AS sent_at, s.<message_id> AS message_id FROM <sent_table> s JOIN <addresses_table> a ON a.<id> = s.<address_id>",
    "webhooks": "SELECT a.<address_col> AS address, a.<webhook_url_col> AS url, a.<webhook_secret_col> AS secret FROM <addresses_table> a WHERE a.<webhook_url_col> IS NOT NULL",
    "held_names": "SELECT <local_col> AS local FROM <held_names_table> WHERE <held_until_col> > strftime('%s','now')"
  },
  "export_back": {
    "mail_insert": "INSERT OR IGNORE INTO <mail_table> (<id>, <address_id>, <from>, <from_name>, <subject>, <text>, <html>, <received>, <otp>, <otp_link>) SELECT :id, a.<id>, :from_addr, :from_name, :subject, :body_text, :body_html, :received_at, :otp_code, :otp_link FROM <addresses_table> a WHERE a.<address_col> = :address",
    "sent_insert": "INSERT OR IGNORE INTO <sent_table> (<id>, <address_id>, <to>, <subject>, <text>, <html>, <sent_at>, <message_id>) SELECT :id, a.<id>, :to_addr, :subject, :body_text, :body_html, :sent_at, :message_id FROM <addresses_table> a WHERE a.<address_col> = :address",
    "delete_mail": "DELETE FROM <mail_table> WHERE <id> = :v1_id",
    "delete_address": "DELETE FROM <addresses_table> WHERE <address_col> = :address",
    "disable_token": "UPDATE <addresses_table> SET <token_col> = 'disabled-by-rollback:' || hex(randomblob(16)) WHERE <address_col> = :address",
    "delete_webhook": "UPDATE <addresses_table> SET <webhook_url_col> = NULL, <webhook_secret_col> = NULL WHERE <address_col> = :address"
  }
}
```

Run: `npm run test:scripts`
Expected: PASS.

- [ ] **Step 3: Smoke-test against the local D1** (local files only)

```bash
node --experimental-strip-types --no-warnings scripts/migrate-v1.mjs --source migration-work/v1.sqlite \
  --mapping migration-work/v1-mapping.json --domain shellmail.test --redact --out migration-work/v2-import.sql \
  --test-address contract-test --test-owner owner@example.com
npx wrangler d1 migrations apply shellmail-v2 --local
npx wrangler d1 execute shellmail-v2 --local --file migration-work/v2-import.sql.precheck.sql
npx wrangler d1 execute shellmail-v2 --local --file migration-work/v2-import.sql
npx wrangler d1 execute shellmail-v2 --local --command "SELECT COUNT(*) FROM tokens WHERE v1_plan IS NOT NULL"
```

(`migration-work/` is git-ignored; build any small v1-shaped SQLite there and a matching mapping.) Expected: every pre-check count 0; the token count equals `addresses` in the report. Run the `execute --file` line a second time: no errors, same count.

- [ ] **Step 4: Write the owner's procedure**

````markdown
# Migrating v1 data

The migration turns each v1 address and token into a Full token under an owner keyed by the address's recovery email (spec section 13). It reads a **local copy** of v1's database and writes a SQL file; it never connects to anything. Every step that touches a Cloudflare account is **OWNER-RUN**: an agent never runs it.

Work in a directory outside the repository (for example `~/shellmail-migration`, mode 700). Every file in it holds tokens, token hashes or mail. Delete it when the runbook says so.

## Step 1. Read v1's schema (OWNER-RUN, read-only)

```bash
npx wrangler d1 list                                  # find v1's database name: call it $V1_DB below
npx wrangler d1 execute $V1_DB --remote --command \
  "SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name"
```

This returns table definitions only, no rows. Share the output with whoever fills in the mapping (step 4).

## Step 2. Planning counts (OWNER-RUN, read-only, aggregates only)

Replace `<table>` and `<column>` with names from step 1. Each query returns counts or lengths, never a value from a row.

| # | Question | Query |
|---|---|---|
| Q1 | Rows per table | `SELECT COUNT(*) FROM <table>` (each table) |
| Q2 | Live and deleted addresses | `SELECT <deleted_col> IS NULL AS live, COUNT(*) FROM <addresses> GROUP BY 1` |
| Q3 | Plans | `SELECT <plan_col>, COUNT(*) FROM <addresses> GROUP BY 1` |
| Q4 | Owners (distinct recovery emails) | `SELECT COUNT(DISTINCT lower(trim(<recovery_col>))) FROM <addresses>` |
| Q5 | Owners with several addresses | `SELECT COUNT(*) FROM (SELECT 1 FROM <addresses> GROUP BY lower(trim(<recovery_col>)) HAVING COUNT(*) > 1)` |
| Q6 | How tokens are stored | `SELECT length(<token_col>) AS len, substr(<token_col>, 1, 3) AS head, COUNT(*) FROM <addresses> GROUP BY 1, 2` |
| Q7 | Recovery emails that cannot be owners | `SELECT COUNT(*) FROM <addresses> WHERE <recovery_col> NOT LIKE '%_@_%._%'` |
| Q8 | Addresses v2 cannot receive for | `SELECT COUNT(*) FROM <addresses> WHERE lower(<address_col>) GLOB '*[^a-z0-9._@-]*'` |
| Q9 | Mail to copy | `SELECT COUNT(*), MAX(length(<text_col>)), MAX(length(<html_col>)), SUM(length(<text_col>) + length(<html_col>)) FROM <mail> WHERE <received_col> > <7 days ago>` |
| Q10 | Sent in the last day and week | `SELECT SUM(<sent_at> > <1 day ago>), SUM(<sent_at> > <7 days ago>) FROM <sent>` |
| Q11 | Webhooks, and how many are not https | `SELECT COUNT(<webhook_col>), SUM(<webhook_col> NOT LIKE 'https://%') FROM <addresses>` |
| Q12 | Verified recovery emails | `SELECT COUNT(*) FROM <addresses> WHERE <verified_col> IS NOT NULL` |
| Q13 | Active in the last 30 days | `SELECT COUNT(DISTINCT <address_id>) FROM <mail or sent> WHERE <time> > <30 days ago>` |
| Q14 | Names v1 still holds after deletion (14 days) | `SELECT COUNT(*) FROM <held names or deleted addresses> WHERE <held_until> > <now>` |
| Q15 | Recovery emails on a ShellMail domain | `SELECT COUNT(*) FROM <addresses> WHERE lower(<recovery_col>) LIKE '%@shellmail.ai' OR lower(<recovery_col>) LIKE '%.shellmail.ai'` |
| Q16 | Duplicate addresses after lowercasing | `SELECT COUNT(*) FROM (SELECT 1 FROM <addresses> GROUP BY lower(trim(<address_col>)) HAVING COUNT(*) > 1)` |
| Q17 | v1's own paths (for the route inventory) | none: list the paths v1's Worker serves from its route or custom-domain settings in the dashboard (runbook A2) |

Record the answers (numbers only) in the cutover checklist. Q11 decides how much the webhook signature format matters (plan, open decision D1). Q15 counts the migrated owners who keep their token but never get owner-key or recovery mail (v2 refuses to mail its own domains); they are listed in the notice's FAQ. Q16 must be 0 (or each duplicate decided by hand): the migration keeps the first and counts the rest as `address_duplicate`.

## Token storage

Q6 tells how v1 kept tokens:

- `head` is `sm_` for every row: **plaintext**. Set `"token_format": "plaintext"`; the migration stores only their SHA-256. The local copy then holds live credentials: treat it as a password file.
- `len` is 64 for every row: probably **hex SHA-256**. Confirm with the owner's own token, without sending it anywhere:
  ```bash
  printf %s "$MY_SM_TOKEN" | shasum -a 256       # prints <hash>
  npx wrangler d1 execute $V1_DB --remote --command "SELECT COUNT(*) FROM <addresses> WHERE <token_col> = '<hash>'"
  ```
  `1`: set `"token_format": "sha256_hex"`.
- Anything else (another length, mixed shapes, a salt column, bcrypt's `$2`): **stop**. v2 would need a new entry in `HASH_SCHEMES` (`src/policy.ts`) that can find a token by an indexed lookup; a per-row salt cannot. This is a design change for the owner.

## Step 3. Make the local copy (OWNER-RUN, read-only on v1)

```bash
npx wrangler d1 export $V1_DB --remote --output v1-copy.sql
sqlite3 v1-copy.sqlite < v1-copy.sql
chmod 600 v1-copy.sql v1-copy.sqlite
```

## Step 4. Write the mapping

Copy `scripts/v1-mapping.example.json` to the work directory as `v1-mapping.json` and replace each placeholder with v1's names from step 1. Each query must return exactly the columns in `scripts/lib/v1-rows.ts`. `held_names` returns the local parts v1 still holds (Q14). `recovery_verified` must be 1 only where v1 recorded a verified recovery email: it decides whether an address may join a v2 owner who signed up with the same email. The `export_back` templates include `disable_token` and `delete_webhook` (rollback, runbook R4). Check it against the copy:

```bash
sqlite3 v1-copy.sqlite "SELECT COUNT(*) FROM (<the addresses query>)"     # equals Q2's live count
```

## Step 5. Build the import

The CLI refuses real data for any domain but `shellmail.ai` (a non-redacted build for staging fails) and refuses `--redact` for `shellmail.ai`.

Reserved names first, for both environments (before anything else, so no one can take a v1 name in v2 meanwhile):

```bash
node --experimental-strip-types --no-warnings ~/shellmail-v2/scripts/migrate-v1.mjs \
  --source v1-copy.sqlite --mapping v1-mapping.json --domain shellmail.ai --names-only --out v2-names.sql
```

Staging (redacted: no address, email, token, subject, body, message id, sender domain or link host survives; sizes and grouping do):

```bash
node --experimental-strip-types --no-warnings ~/shellmail-v2/scripts/migrate-v1.mjs \
  --source v1-copy.sqlite --mapping v1-mapping.json --domain v2test.shellmail.ai --out v2-import-staging.sql \
  --redact --reserved-email-domains shellmail.ai --test-address contract-test --test-owner <owner email>
```

Production (at cutover, not redacted):

```bash
node --experimental-strip-types --no-warnings ~/shellmail-v2/scripts/migrate-v1.mjs \
  --source v1-copy.sqlite --mapping v1-mapping.json --domain shellmail.ai --out v2-import.sql \
  --reserved-email-domains <the Worker's RESERVED_EMAIL_DOMAINS> --test-address contract-prod --test-owner <owner email>
```

The report is counts only. `addresses` must equal Q2's live count minus `skipped`; every `skipped` reason needs a decision before production (`recovery_email_invalid` and `address_unsupported` addresses are not migrated and their users must be told). `notes` counts addresses that migrate but need attention: `recovery_email_reserved` (Q15) and `recovery_unverified`. The test address token is printed once on stderr; keep it for the contract run only.

Each build also writes `<out>.precheck.sql`: read-only queries, one count each.

## Step 5b. Pre-check (OWNER-RUN, read-only)

```bash
npx wrangler d1 execute <v2 database> --remote [--env staging] --file v2-import.sql.precheck.sql
```

Every count must be 0:

- `address_conflicts_N`: v2 already gave one of the addresses to someone else. The import would fail on it (the inbox insert only ignores its own id, so `UNIQUE(address)` aborts the statement): find out how the name got out (`v1_reserved_names` should have prevented it) and decide by hand.
- `unverified_joins_N`: a v2 owner signed up with a recovery email that v1 never verified. Those addresses are **not** joined (their token is not created); the owner decides per address, after checking with the v2 owner, and adds them by hand or verifies through v1 and re-runs.

Before applying migration 0012 to a database that already has data (staging, production), check that its unique index can be built. Phase 1 never sets `assigned_token`, so this is 0 unless someone wrote it by hand:

```sql
SELECT COUNT(*) FROM (SELECT assigned_token FROM inboxes
  WHERE keep = 1 AND assigned_token IS NOT NULL AND deleted_at IS NULL GROUP BY assigned_token HAVING COUNT(*) > 1);   -- 0, or 0012's idx_inboxes_v1_address fails
```

## Step 6. Apply (OWNER-RUN)

```bash
npx wrangler d1 migrations apply shellmail-v2-staging --remote --env staging    # 0012 first (0010/0011: Stage A)
npx wrangler d1 execute shellmail-v2-staging --remote --env staging --file v2-names.sql
npx wrangler d1 execute shellmail-v2-staging --remote --env staging --file v2-import-staging.sql
```

The file can be applied again: ids are derived from v1's, appended body pieces check the length they extend, and nothing a user deleted or changed in v2 comes back (tombstones in `v1_deletions`, `v2_changed_at` on tokens and webhooks). What v1 changed between runs does come through: a re-run takes v1's newer token hash, plan and webhook unless v2 changed that row. That is what makes the delta run after cutover safe.

**Atomicity.** `wrangler d1 execute --file` may apply a large file in several batches, so a failure can leave part of it applied. Every statement is idempotent: fix the cause and run the same file again. Never edit the file by hand to "skip" a failing statement; a failure is a collision to decide (step 5b).

## Step 7. Check (OWNER-RUN, read-only, counts only)

```sql
SELECT COUNT(*) FROM tokens WHERE v1_plan IS NOT NULL;                         -- = report.addresses
SELECT COUNT(*) FROM owners WHERE owner_key_hash LIKE 'unset:%';                -- <= report.owners
SELECT COUNT(*) FROM tokens t WHERE t.v1_plan IS NOT NULL AND NOT EXISTS
  (SELECT 1 FROM inboxes i WHERE i.assigned_token = t.id AND i.keep = 1);      -- 0: every token has its address
SELECT COUNT(*) FROM inboxes WHERE origin = 'v1' AND assigned_token IS NULL;   -- 0
SELECT v1_plan, send_quota_daily, COUNT(*) FROM tokens WHERE v1_plan IS NOT NULL GROUP BY 1, 2;   -- matches Q3
SELECT COUNT(*) FROM messages m JOIN inboxes i ON i.id = m.inbox_id WHERE i.origin = 'v1';        -- = report.mail
SELECT COUNT(*) FROM v1_reserved_names;                                        -- = report.reserved_names (>= live + held)
SELECT COUNT(*) FROM owners o WHERE EXISTS (SELECT 1 FROM tokens t WHERE t.owner_id = o.id AND t.v1_plan IS NOT NULL)
  AND o.full_tokens_allowed = 0;                                               -- 0: migrated owners may create Full tokens
SELECT COUNT(*) FROM inboxes i JOIN v1_reserved_names r ON r.local = substr(i.address, 1, instr(i.address, '@') - 1)
  WHERE i.origin = 'v2';                                                       -- 0: no v2 inbox holds a v1 name
```

Run these again after the delta (runbook C7), with the delta report's numbers.
````

- [ ] **Step 5: Commit**

```bash
git add scripts/migrate-v1.mjs scripts/migrate-v1.test.mjs scripts/v1-mapping.example.json docs/migration.md
git commit -m "feat: migration CLI with production-only real data, pre-checks and reserved names

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 16: The v1 contract from public documents

The contract is a list of cases, each naming the public source it comes from; shapes and statuses follow openapi.json (EmailSummary and Email fields with `expires_at`, send `201` and required `body_text`, recover `200`, `/health` `{service, status, domain}`, OTP's nullable `code` and `link`, search limit 100, ThreadSummary and Thread with `direction`, webhook GET and a caller-chosen secret, sent items with `received_at`, errors carrying an `error` message). The same cases run in Vitest against a token loaded through `buildImport` (as staging will be) and, in Task 17, over HTTP against a deployed server.

**Files:**
- Create: `test/v1-contract/contract.ts`, `test/v1-contract.test.ts`, `docs/v1-contract.md`
- Modify: `PROVENANCE.md`

- [ ] **Step 1: Write the contract**

```ts
// test/v1-contract/contract.ts
// The v1 API contract, written only from v1's public documents (docs/v1-contract.md lists them; shapes follow
// https://shellmail.ai/openapi.json, the most precise of them), as checks
// any client of v1 relies on. Runs in Vitest against a local Worker (test/v1-contract.test.ts) and over HTTP
// against a deployed server (scripts/v1-contract.mjs). No Vitest or Worker imports here.
export interface Res {
  status: number;
  json: any;
  text: string;
}

export interface Api {
  // token: undefined uses the Full token under test; null sends no Authorization header.
  call(method: string, path: string, body?: unknown, token?: string | null): Promise<Res>;
  // Gets one email into the mailbox. Locally a simulated delivery; over HTTP the address mails itself.
  receive(o: { subject: string; text: string }): Promise<void>;
  address: string;
  token: string;
  sandboxToken?: string; // for the v2 profile check
}

export interface Case {
  id: string;
  source: string; // where in v1's public documents the behavior is stated
  needs?: "receive" | "send" | "destroy"; // over HTTP these run only when allowed
  run(api: Api): Promise<void>;
}

export class ContractError extends Error {}
export function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new ContractError(msg);
}

type Kind = "string" | "number" | "boolean" | "array" | "object" | "string|null" | "number|null" | "object|null";
export function shape(value: any, spec: Record<string, Kind>, where: string): void {
  check(value && typeof value === "object", `${where}: expected an object`);
  for (const [key, kind] of Object.entries(spec)) {
    const v = value[key];
    const actual = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
    check(kind.split("|").includes(actual), `${where}.${key}: expected ${kind}, got ${actual}`);
  }
}

const ok = (r: Res, where: string) => check(r.status >= 200 && r.status < 300, `${where}: HTTP ${r.status} ${r.text.slice(0, 200)}`);
// openapi.json EmailSummary and Email.
const EMAIL = {
  id: "string", from_addr: "string|null", from_name: "string|null", subject: "string|null", received_at: "string",
  is_read: "boolean", otp_code: "string|null", otp_link: "string|null", expires_at: "string|null",
} as const;
const FULL_EMAIL = { ...EMAIL, body_text: "string|null", body_html: "string|null", is_archived: "boolean" } as const;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
// openapi.json Error: {"error": "<message>"}. v2 adds code and next_step beside it.
const isError = (r: Res) => typeof r.json?.error === "string" && r.json.error.length > 0;
const unique = () => `contract-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

async function received(api: Api, subject: string) {
  const list = await api.call("GET", "/api/mail?limit=100");
  const e = list.json.emails.find((m: any) => m.subject === subject);
  check(e, `the email "${subject}" is listed`);
  return e;
}

export const CASES: Case[] = [
  {
    id: "health",
    source: "llms.txt, Links: Health Check https://shellmail.ai/health; ClawHub SKILL.md: GET /health (unauthenticated)",
    async run(api) {
      const r = await api.call("GET", "/health", undefined, null);
      ok(r, "GET /health");
      // openapi.json /health: {service, status, domain}.
      shape(r.json, { service: "string", status: "string", domain: "string" }, "health");
    },
  },
  {
    id: "auth-required",
    source: "llms.txt, Authentication: all endpoints except POST /api/addresses require Bearer token auth",
    async run(api) {
      const r = await api.call("GET", "/api/mail", undefined, null);
      check(r.status === 401, `GET /api/mail without a token: expected 401, got ${r.status}`);
      check(isError(r), "error responses carry an `error` message string");
    },
  },
  {
    id: "list",
    source: 'llms.txt, List Emails: GET /api/mail, unread/limit/offset; Returns {"address", "unread_count", "emails": [...]}',
    async run(api) {
      const r = await api.call("GET", "/api/mail?limit=5&offset=0");
      ok(r, "GET /api/mail");
      shape(r.json, { address: "string", unread_count: "number", emails: "array" }, "list");
      check(r.json.address === api.address, "list.address is the token's address");
      check(r.json.emails.length <= 5, "limit is honored");
      for (const e of r.json.emails) shape(e, EMAIL, "list.emails[]");
    },
  },
  {
    id: "receive-read-flags-delete",
    source: "llms.txt: Read Email (GET /api/mail/:id), Mark Read/Archive (PATCH), Delete Email (DELETE); SKILL.md API table",
    needs: "receive",
    async run(api) {
      const subject = unique();
      await api.receive({ subject, text: "Contract body. Your verification code is 482913." });
      const e = await received(api, subject);
      const read = await api.call("GET", `/api/mail/${e.id}`);
      ok(read, "GET /api/mail/:id");
      shape(read.json, FULL_EMAIL, "read");
      check(ISO.test(read.json.received_at), "received_at is an ISO 8601 time");
      check(read.json.expires_at === null || Date.parse(read.json.expires_at) > Date.parse(read.json.received_at), "expires_at is after received_at");
      check(read.json.id === e.id && read.json.subject === subject, "read returns the same email");
      check(String(read.json.body_text ?? read.json.body_html).includes("Contract body"), "read returns the body");

      ok(await api.call("PATCH", `/api/mail/${e.id}`, { is_read: true }), "PATCH is_read");
      const unread = await api.call("GET", "/api/mail?unread=true&limit=100");
      check(!unread.json.emails.some((m: any) => m.id === e.id), "unread=true leaves out a read email");
      ok(await api.call("PATCH", `/api/mail/${e.id}`, { is_archived: true }), "PATCH is_archived");

      ok(await api.call("DELETE", `/api/mail/${e.id}`), "DELETE /api/mail/:id");
      check((await api.call("GET", `/api/mail/${e.id}`)).status === 404, "a deleted email is gone");
    },
  },
  {
    id: "read-unknown",
    source: "llms.txt, Read Email (an id that is not in the mailbox cannot be read)",
    async run(api) {
      const r = await api.call("GET", "/api/mail/em_aaaaaaaaaaaaaaaa");
      check(r.status === 404, `unknown id: expected 404, got ${r.status}`);
      check(isError(r), "a 404 carries an `error` message");
    },
  },
  {
    id: "otp",
    source: 'llms.txt, Get Latest OTP: GET /api/mail/otp?timeout=&from=; Returns {"found": true, "code", "from", "subject"}',
    needs: "receive",
    async run(api) {
      const subject = unique();
      await api.receive({ subject, text: "Your verification code is 739104" });
      const r = await api.call("GET", "/api/mail/otp?timeout=30000");
      ok(r, "GET /api/mail/otp");
      shape(r.json, { found: "boolean" }, "otp");
      check(r.json.found === true && r.json.code === "739104", `otp finds the newest code (got ${JSON.stringify(r.json.code)})`);
      shape(r.json, { code: "string", link: "string|null", from: "string|null", subject: "string|null", email_id: "string", received_at: "string" }, "otp");
      const none = await api.call("GET", "/api/mail/otp?from=no-such-sender.invalid");
      ok(none, "GET /api/mail/otp with from");
      check(none.json.found === false, "from filters by sender");
      // openapi.json: code and link are nullable and present.
      check(none.json.code === null && none.json.link === null, "a miss returns code: null and link: null");
    },
  },
  {
    id: "search",
    source: 'llms.txt, Search Emails: GET /api/mail/search?q=&from=&has_otp=&limit=; Returns {"count", "emails": [...]}',
    async run(api) {
      const r = await api.call("GET", "/api/mail/search?q=contract&has_otp=true&limit=100");
      ok(r, "GET /api/mail/search (limit 100, openapi.json's maximum)");
      shape(r.json, { count: "number", emails: "array" }, "search");
      check(r.json.count === r.json.emails.length, "search.count is the number of emails returned");
      for (const e of r.json.emails) shape(e, EMAIL, "search.emails[]");
    },
  },
  {
    id: "send-sent",
    source: 'llms.txt, Send Email: POST /api/mail/send {to, subject, body_text, body_html?, reply_to_id?}; Returns {"ok": true, "id", "message_id": "<...@shellmail.ai>"}; List Sent Emails',
    needs: "send",
    async run(api) {
      const subject = unique();
      const r = await api.call("POST", "/api/mail/send", { to: api.address, subject, body_text: "Contract send." });
      check(r.status === 201, `POST /api/mail/send: expected 201 (openapi.json), got ${r.status} ${r.text.slice(0, 200)}`);
      shape(r.json, { ok: "boolean", id: "string", message_id: "string" }, "send");
      check(r.json.ok === true && /^<[^<>@\s]+@[^<>\s]+>$/.test(r.json.message_id), "send returns ok and a Message-ID");
      const sent = await api.call("GET", "/api/mail/sent?limit=50&offset=0");
      ok(sent, "GET /api/mail/sent");
      shape(sent.json, { address: "string", sent_count: "number", emails: "array" }, "sent");
      const item = sent.json.emails.find((e: any) => e.subject === subject);
      check(item, "the sent email is listed");
      shape(item, { id: "string", to_addr: "string", subject: "string|null", received_at: "string", message_id: "string" }, "sent.emails[]");
      const missing = await api.call("POST", "/api/mail/send", { to: api.address, subject });
      check(missing.status === 400 && isError(missing), "body_text is required (openapi.json)");
    },
  },
  {
    id: "threads",
    source: 'llms.txt, List Threads: GET /api/mail/threads {"threads", "count"}; Get Thread: GET /api/mail/threads/:id {"thread_id", "subject", "messages", "message_count"}',
    async run(api) {
      const r = await api.call("GET", "/api/mail/threads?limit=20&offset=0");
      ok(r, "GET /api/mail/threads");
      shape(r.json, { threads: "array", count: "number" }, "threads");
      for (const t of r.json.threads) {
        shape(t, { thread_id: "string", message_count: "number", unread_count: "number", last_message_at: "string", subject: "string|null", last_message: "object|null" }, "threads[]");
        if (t.last_message) check(["inbound", "outbound"].includes(t.last_message.direction), "last_message.direction is inbound or outbound");
      }
      const first = r.json.threads[0];
      if (!first) return;
      const t = await api.call("GET", `/api/mail/threads/${first.thread_id}`);
      ok(t, "GET /api/mail/threads/:id");
      shape(t.json, { thread_id: "string", subject: "string|null", messages: "array", message_count: "number" }, "thread");
      check(t.json.message_count === t.json.messages.length, "message_count counts the messages");
      for (const m of t.json.messages) {
        shape(m, { id: "string", from_addr: "string|null", to_addr: "string|null", subject: "string|null", body_text: "string|null", received_at: "string", is_read: "boolean" }, "thread.messages[]");
        check(["inbound", "outbound"].includes(m.direction), "a message's direction is inbound or outbound");
      }
    },
  },
  {
    id: "webhook",
    source: "openapi.json: GET /api/webhook {configured, url, has_secret}; PUT {url, secret?} -> {ok, url, secret}; DELETE",
    async run(api) {
      const before = await api.call("GET", "/api/webhook");
      ok(before, "GET /api/webhook");
      shape(before.json, { configured: "boolean", url: "string|null", has_secret: "boolean" }, "webhook status");
      const r = await api.call("PUT", "/api/webhook", { url: "https://contract-test.example.com/hook" });
      ok(r, "PUT /api/webhook");
      shape(r.json, { ok: "boolean", url: "string", secret: "string" }, "webhook");
      check(r.json.secret.startsWith("whsec_"), "a generated secret starts with whsec_");
      const own = await api.call("PUT", "/api/webhook", { url: "https://contract-test.example.com/hook", secret: "contract-secret-0123456789" });
      check(own.json?.secret === "contract-secret-0123456789", "PUT keeps a secret the caller chose");
      const after = await api.call("GET", "/api/webhook");
      check(after.json.configured === true && after.json.has_secret === true && !after.text.includes("contract-secret"), "GET shows a secret exists, never the secret");
      ok(await api.call("DELETE", "/api/webhook"), "DELETE /api/webhook");
    },
  },
  {
    id: "auth-status",
    source: 'llms.txt, Authentication Tiers: GET /api/auth/status -> {"address", "plan", "daily_limit", "authentication": {...}}',
    async run(api) {
      const r = await api.call("GET", "/api/auth/status");
      ok(r, "GET /api/auth/status");
      shape(r.json, { address: "string", plan: "string", daily_limit: "number", authentication: "object" }, "status");
      check(r.json.daily_limit === ({ free: 10, shell: 50, reef: 100 } as Record<string, number>)[r.json.plan], "daily_limit matches the plan (Free 10, Shell 50, Reef 100)");
    },
  },
  {
    id: "recover",
    source: "llms.txt, Recover Token: POST /api/recover {address, recovery_email} sends a new token to the recovery email",
    async run(api) {
      // A recovery email that does not match: nothing is sent and nothing is revealed.
      const r = await api.call("POST", "/api/recover", { address: api.address, recovery_email: "not-the-owner@contract-test.invalid" }, null);
      check(r.status === 200, `POST /api/recover: expected 200 (openapi.json), got ${r.status}`);
      check(!/sm_[a-z0-9]/i.test(r.text), "the response never contains a token");
    },
  },
  {
    id: "signup-gone",
    source: "v2 change (spec section 9): POST /api/addresses returns 410 with the upgrade command",
    async run(api) {
      const r = await api.call("POST", "/api/addresses", { local: "contract-new", recovery_email: "x@contract-test.invalid" }, null);
      check(r.status === 410 && r.json.code === "gone", `POST /api/addresses: expected 410 gone, got ${r.status}`);
    },
  },
  {
    id: "sandbox-refused",
    source: "v2 property (spec section 4): v1 paths serve Full tokens only",
    async run(api) {
      if (!api.sandboxToken) return;
      const r = await api.call("GET", "/api/mail", undefined, api.sandboxToken);
      check(r.status === 403 && r.json.code === "not_in_profile", `Sandbox token on /api/mail: expected 403 not_in_profile, got ${r.status}`);
    },
  },
  {
    id: "delete-address",
    source: "llms.txt, Delete Address: DELETE /api/addresses/me deletes the address and all its mail",
    needs: "destroy",
    async run(api) {
      ok(await api.call("DELETE", "/api/addresses/me"), "DELETE /api/addresses/me");
      check((await api.call("GET", "/api/mail")).status === 401, "the token stops working");
    },
  },
];
```

```ts
// test/v1-contract.test.ts
// The v1 contract, run against a local Worker with a token loaded by the migration, as staging will be.
import { env } from "cloudflare:workers";
import { describe, it } from "vitest";
import { buildImport } from "../scripts/lib/migrate";
import { newSecret } from "../src/lib/crypto";
import { CASES, type Api } from "./v1-contract/contract";
import { call, deliver, pass, signup } from "./helpers";

async function migratedApi(): Promise<Api> {
  const token = newSecret("sm");
  const { statements } = await buildImport(
    { addresses: [{ address: "contract-test@shellmail.ai", token, recovery_email: "owner@example.com", plan: "reef", created_at: null }] },
    { token_format: "plaintext" },
    { domain: "shellmail.test", now: new Date().toISOString() },
  );
  await env.DB.batch(statements.map((s) => env.DB.prepare(s.sql).bind(...s.params)));
  const sandbox = await signup("sandbox-owner@example.com");
  const address = "contract-test@shellmail.test";
  return {
    address,
    token,
    sandboxToken: sandbox.agent_token,
    call: async (method, path, body, t) => call(method, path, { token: t === null ? undefined : (t ?? token), body }),
    receive: async ({ subject, text }) => {
      await deliver({ from: "no-reply@contract.example", to: address, subject, text, auth: pass("contract.example") });
    },
  };
}

describe("v1 contract (from v1's public documents)", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s", async (_id, c) => {
    await c.run(await migratedApi());
  });
});
```

- [ ] **Step 2: Run it**

Run: `npx vitest run test/v1-contract.test.ts`
Expected: PASS, 15 cases. A failing case is a real incompatibility: fix the handler, never the case, unless the case misreads its cited source.

- [ ] **Step 3: Record the sources and the gaps**

```markdown
# The v1 contract, as published

Phase 2 serves ShellMail v1's API from v2 for Full tokens. This file records what v1 promises **in public**, and what v2 does where the public documents are silent. It was written only from these sources (fetched 2026-12-26), never from v1's code:

| Source | What it covers |
|---|---|
| https://shellmail.ai/openapi.json (ShellMail API 1.3.0) | **The reference for shapes and statuses**: every `/api/*` path, request bodies, response schemas (EmailSummary, Email, SentEmailSummary, ThreadSummary, Thread) |
| https://shellmail.ai/llms.txt | Endpoints, limits, webhook payload, `/api/auth/*`, CLI commands, `SHELLMAIL_API_URL` |
| https://shellmail.ai (homepage) | Endpoint list, plan limits, 7-day retention, burst limits, HMAC-signed webhooks |
| npm `@shellmail/sdk` 1.3.0 README | SDK methods; `getOtp({timeout, from, since})`; `baseUrl` option |
| npm `shellmail-mcp` 1.3.0 README | MCP tool names; `SHELLMAIL_TOKEN`, `SHELLMAIL_API_URL` |
| npm `shellmail` 1.5.0 | No README is published; CLI commands come from llms.txt |
| ClawHub skill `shellmail` 1.4.0 SKILL.md (API table) | Endpoints; 14-day address hold |

Where they disagree, openapi.json wins. The executable form of this contract is `test/v1-contract/contract.ts`: each case names its source. The published clients themselves are run against staging before cutover (docs/cutover-runbook.md, B5).

## Endpoints

All need `Authorization: Bearer <token>` except where marked. v2 serves them to tokens with the **Full** profile only; any other token gets `403 not_in_profile`.

| Endpoint | v1 (openapi.json unless noted) | v2 |
|---|---|---|
| `GET /health` (no auth) | `{service, status, domain}` | `{ok: true, service: "shellmail", status: "ok", domain}` |
| `GET /api/mail` | `unread`, `limit` (50, max 100), `offset`; `{address, unread_count, emails: EmailSummary[]}` | Same. Archived mail is left out unless `archived=true` |
| `GET /api/mail/:id` | `Email`; 404 | Same, plus `to_addr`, `message_id`, `in_reply_to`, `sender_verified`, `flags`. Reading does not mark as read |
| `PATCH /api/mail/:id` | `{is_read?, is_archived?}`; 200 | Both accepted; returns `{ok, id, is_read, is_archived}` |
| `DELETE /api/mail/:id` | 200, permanent | `{ok, id, deleted: true}` |
| `GET /api/mail/otp` | `timeout` (ms, max 30000), `from`, `since`; `{found, code\|null, link\|null, from, subject, email_id, received_at}` | Same. A mail with only a link is found (`code: null`). Not found: `{found: false, code: null, link: null}`. Adds `sender_verified` |
| `GET /api/mail/search` | `q` (subject, body, sender), `from`, `has_otp`, `limit` (20, max 100); `{count, emails}` | Same. Body means the visible text part, first 20,000 characters; mail copied from v1 is searched the same way |
| `POST /api/mail/send` | requires `to, subject, body_text`; `body_html?`, `reply_to_id?`; **201** `{ok, id, message_id}`; 429; 503 | Same. One recipient. With `reply_to_id`, `to` and `subject` may be left out (they default to the original's sender, lowercased, and `Re: <subject>`) |
| `GET /api/mail/sent` | `limit` (50, max 100), `offset`; items `{id, to_addr, subject, received_at, message_id}` | Same; `received_at` is the send time. Adds `body_text`, `body_html`, `status`, `thread_id` |
| `GET /api/mail/threads` | `limit` (20, max 100), `offset`; `{threads: ThreadSummary[], count}` | ThreadSummary: `{thread_id, subject, message_count, unread_count, last_message_at, last_message: {id, from_addr, from_name, to_addr, direction, received_at}}`; includes sent mail |
| `GET /api/mail/threads/:id` | `Thread`; 404 | `{thread_id, subject, message_count, messages}`; each message `{id, from_addr, from_name, to_addr, subject, body_text, body_html, direction: "inbound"\|"outbound", received_at, is_read, message_id}` |
| `PUT /api/webhook` | `{url, secret?}` → `{ok, url, secret}` | Same. A caller's secret is 16-256 printable ASCII characters; otherwise v2 makes `whsec_...`. https on port 443, public hosts only (below) |
| `GET /api/webhook` | `{configured, url, has_secret}` | Same; the secret is never shown again |
| `DELETE /api/webhook` | 200 | `{ok, deleted}` |
| `POST /api/recover` (no auth) | `{address, recovery_email}`; **200** whether or not it matched | Same, for addresses migrated from v1 only. The new token replaces the old one **at its first use**; until then both work |
| `DELETE /api/addresses/me` | 200; deletes address and all mail; name held 14 days (SKILL.md) | Deletes mail, revokes the token and any pending replacement. The address is never handed out again |
| `POST /api/addresses` (no auth) | `{local (2-64), recovery_email}`; 201, 409 | **`410 gone`**, "Upgrade with: npx shellmail@2 setup" (spec section 9) |
| `GET /api/auth/status` | llms.txt only: `{address, plan, daily_limit, authentication}` | Same; adds `sent_today`; `authentication: {recovery_email_verified, send_suspended}` |
| `POST /api/auth/verify-recovery/request`, `/confirm` | llms.txt only | As before; always `202` for request |

**EmailSummary** (lists, search): `id, from_addr, from_name, subject, received_at, is_read, otp_code, otp_link, expires_at`; **Email** adds `body_text, body_html, is_archived`. `expires_at` is `received_at` plus the address's retention (7 days for migrated addresses), or `null` when the address keeps mail indefinitely. v2 adds `thread_id`, `sender_verified` and `flags`.

**Errors**: v1's documents show `{"error": "<message>"}`. On `/api/*` v2 answers `{"error": "<message>", "code": "<code>", "next_step": "<hint>"}`: `error` stays the human message, so a v1 client that prints it still works; `code` is what scripts should test. `/v2/*` keeps v2's own shape.

**Webhook delivery** (`email.received`): the payload documented in llms.txt, signed with `X-ShellMail-Signature: <hex HMAC-SHA256 of the raw body, keyed with the secret>`. Slack and Discord URLs get a one-line message instead. One attempt, 10-second timeout, redirects never followed. Refused URLs: anything but https on 443, credentials in the URL, IP literals, special-use names (`.local`, `.internal`, `.test`, ...), `*.workers.dev`, `*.pages.dev`, and the service's own zone.

## Full is v1's raw behavior

The v1 paths show every message, verified sender or not, with its body as sent, as v1 did. v2 adds `sender_verified` and `flags` so a careful client can tell. Codes and links come from v2's extraction, so text hidden from a human reader is never offered as `otp_code`. A Full token calling v2's Sandbox endpoints gets the Sandbox view, sender checks included. Mail copied from v1 is marked unverified (its authentication was never recorded), so no Sandbox view ever shows it.

## Where the public documents are silent

Settled by openapi.json since the first draft: the list item fields, the OTP not-found shape and `since`, search reaching bodies, search and list limits (100), send's 201 and required `body_text`, recover's 200, the thread shapes and `direction` values, the webhook GET/PUT shapes and custom secret, the sent item fields, `expires_at`, and `/health`.

Still open; "owner" marks the ones in the plan's open decisions.

1. PATCH and DELETE response bodies (openapi: "200", no schema): `{ok: true, ...}`.
2. `from` filter: domain, substring or address? v2: the sender's domain or a subdomain of it; a value with `@` must equal the whole address. `from=github.com` does not match `evilgithub.com`.
3. Archived mail in the default list: v2 leaves it out.
4. The daily send window: v2 counts the last 24 hours; failed sends do not count. Server-wide caps (per owner, global) can refuse a send under the plan quota: `429 send_capacity_reached`.
5. Send: one recipient only; no display name on From.
6. Webhook signature format, retries and whether http URLs were allowed (owner, D1). http webhooks are dropped by the migration and counted.
7. Threads: the id format (v2: `th_` + 16 base32 characters) and how v1 grouped messages (v2: References root, then In-Reply-To, then Message-ID).
8. Error codes and statuses beyond 429/503 for send: v2 uses `429 send_quota_exceeded` (with `daily_limit`), `429 rate_limited` (burst), `403 send_suspended`, `503 sending_disabled`.
9. How a token reaches the Reef plan, and retention per plan ("7 days (free tier)"): v2 keeps 7 days for every migrated address (owner, D4).
10. The 14-day address hold and reclaiming through `POST /api/addresses`: signup is gone in v2; every v1 name, live or held, is reserved in `v1_reserved_names` and never handed out (D10).
11. `/api/auth/*` is in llms.txt but not in openapi.json: v2 serves it as llms.txt describes (owner, D12).
12. The `authentication` object of `/api/auth/status`.
13. MCP tool list: llms.txt names 10 tools, the shellmail-mcp README 8 (no threads tools). `GET /v2/me` lists all 10 for a Full token.
14. The ClawHub `addresses` command ("show current address info") has no documented endpoint; v2 serves none (clients can use `GET /api/auth/status` or `GET /v2/me`).
15. Whether reading an email marks it read: v2 does not.
16. Whether recover revoked the old token at once: v2 waits for the new token's first use, so a stranger's recover request cannot cut an agent off.
```

```diff
diff --git a/PROVENANCE.md b/PROVENANCE.md
--- a/PROVENANCE.md
+++ b/PROVENANCE.md
@@ -4,5 +4,7 @@ ShellMail v2 is a new codebase, started 2026-12-24 in a fresh repository with no
 
 It is reimplemented from a written behavior specification (`docs/`), not from the code of ShellMail v1 or of the project v1 was forked from. Ideas and public interfaces (an inbox API, verification-code extraction, Cloudflare Workers with D1) are carried forward; source code is not.
 
+The v1 compatibility paths (phase 2) were written from v1's public documentation only: https://shellmail.ai/openapi.json, https://shellmail.ai/llms.txt, the shellmail.ai homepage, the npm READMEs of `@shellmail/sdk` and `shellmail-mcp`, and the API table of the published ClawHub skill. Neither v1's source nor the code inside its npm packages was read; the published v1 clients are only run, as black boxes, against staging. `docs/v1-contract.md` lists the sources and every point where they are silent. The migration reads v1's data through owner-written SQL (`v1-mapping.json`, kept out of the repository), not v1's code.
+
 Third-party material:
 - `research/data/llmail40-attacks.json`: 40 attack emails sampled from Microsoft's LLMail-Inject dataset (MIT license; Abdelnabi et al., arXiv 2506.09956).
```

- [ ] **Step 4: Commit**

```bash
git add test/v1-contract/contract.ts test/v1-contract.test.ts docs/v1-contract.md PROVENANCE.md
git commit -m "test: v1 contract from openapi.json and the public docs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 17: HTTP contract runner

**Files:**
- Create: `scripts/v1-contract.mjs`

- [ ] **Step 1: Write the runner**

```js
// scripts/v1-contract.mjs
// Runs the v1 contract (test/v1-contract/contract.ts) over HTTP against a deployed server.
//
//   SHELLMAIL_TOKEN=sm_... node --experimental-strip-types --no-warnings scripts/v1-contract.mjs \
//     --base https://shellmail-v2-staging.<account>.workers.dev --address contract-test@v2test.shellmail.ai \
//     [--allow-send] [--allow-destroy] [--sandbox-token-env SANDBOX_TOKEN] [--get-only]
//
// The token is read from the environment, never from the command line, and never printed. By default only
// cases that change nothing outside the test address run. --allow-send lets it mail the test address itself
// (uses quota, and needs Email Routing for that address); --allow-destroy deletes the test address at the end.
// --get-only sends GET requests only (for reading a server you must not change); cases that need more are skipped.
import { parseArgs } from "node:util";
import { CASES } from "../test/v1-contract/contract.ts";

const { values: a } = parseArgs({
  options: {
    base: { type: "string" }, address: { type: "string" },
    "allow-send": { type: "boolean", default: false }, "allow-destroy": { type: "boolean", default: false },
    "get-only": { type: "boolean", default: false }, "sandbox-token-env": { type: "string" },
  },
});
const token = process.env.SHELLMAIL_TOKEN;
if (!a.base || !a.address || !token) throw new Error("--base, --address and SHELLMAIL_TOKEN are required");
const base = new URL(a.base);
// http only for a local `wrangler dev`.
if (base.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(base.hostname)) throw new Error("--base must be https");

class Skip extends Error {}
const api = {
  address: a.address,
  token,
  sandboxToken: a["sandbox-token-env"] ? process.env[a["sandbox-token-env"]] : undefined,
  async call(method, path, body, t) {
    if (a["get-only"] && method !== "GET") throw new Skip(`${method} not allowed with --get-only`);
    const headers = { "User-Agent": "shellmail-v1-contract" };
    const bearer = t === null ? null : (t ?? token);
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(new URL(path, base), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  },
  // The address mails itself, then waits for the message to arrive.
  async receive({ subject, text }) {
    const r = await api.call("POST", "/api/mail/send", { to: a.address, subject, body_text: text });
    if (r.status !== 200) throw new Error(`self-send failed: HTTP ${r.status}`);
    for (let i = 0; i < 60; i++) {
      const list = await api.call("GET", "/api/mail?limit=100");
      if (list.json?.emails?.some((e) => e.subject === subject)) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error("the self-sent email did not arrive within 2 minutes");
  },
};

const allowed = { receive: a["allow-send"], send: a["allow-send"], destroy: a["allow-destroy"] };
let failed = 0;
for (const c of CASES) {
  if (c.needs && !allowed[c.needs]) { console.log(`SKIP ${c.id} (needs --allow-${c.needs === "destroy" ? "destroy" : "send"})`); continue; }
  try {
    await c.run(api);
    console.log(`PASS ${c.id}`);
  } catch (e) {
    if (e instanceof Skip) { console.log(`SKIP ${c.id} (${e.message})`); continue; }
    failed++;
    // The message names fields and statuses; it never includes the token.
    console.log(`FAIL ${c.id}: ${String(e.message).replaceAll(token, "<token>")}\n     source: ${c.source}`);
  }
}
console.log(failed ? `${failed} case(s) failed` : "all cases passed");
process.exitCode = failed ? 1 : 0;
```

- [ ] **Step 2: Run it against a local Worker**

```bash
npx wrangler d1 migrations apply shellmail-v2 --local
npx wrangler d1 execute shellmail-v2 --local --file migration-work/v2-import.sql   # from Task 15, with --test-address
npx wrangler dev --port 8799 --var MAILER_MODE:memory --var DOMAIN:shellmail.test &
SHELLMAIL_TOKEN=<test token from Task 15> node --experimental-strip-types --no-warnings scripts/v1-contract.mjs \
  --base http://localhost:8799 --address contract-test@shellmail.test
```

Expected: `PASS` for every case except `SKIP` for `receive-read-flags-delete`, `otp`, `send-sent` and `delete-address` (they need `--allow-send` and `--allow-destroy`, and real mail routing), then `all cases passed`. The token never appears in the output. Stop `wrangler dev` afterwards.

- [ ] **Step 3: Commit**

```bash
git add scripts/v1-contract.mjs
git commit -m "feat: v1 contract runner over HTTP

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 18: Export-back for rollback

If the owner rolls back within 7 days, mail that arrived in v2, mail sent from v2 and deletions made in v2 (mail, addresses, webhooks) are written back to v1 with owner-written templates (`export_back` in `v1-mapping.json`). It is lossy by design (spec section 13), with one exception that must not be lossy: v1 still holds every migrated token as it was, so a token v2 revoked, replaced (recover), lowered or suspended would work again after a rollback. Export-back therefore writes the `disable_token` statement for each of them first (and refuses to run without that template when there is one), and lists their addresses in a 0600 `<out>.must-recover` file so those users can be told to recover in v1. The report counts what cannot go back.

**Files:**
- Create: `scripts/lib/export-back.ts`, `scripts/export-back.mjs`, `test/export-back.test.ts`, `scripts/export-back.test.mjs`

- [ ] **Step 1: Write the failing tests**

```ts
// test/export-back.test.ts
import { describe, expect, it } from "vitest";
import { buildExportBack, fill } from "../scripts/lib/export-back";
import { rawEmail } from "./helpers";

const templates = {
  mail_insert: "INSERT INTO mail (id, addr, subj, body) VALUES (:id, :address, :subject, :body_text)",
  delete_mail: "DELETE FROM mail WHERE id = :v1_id",
  delete_address: "DELETE FROM addrs WHERE addr = :address",
};
const raw = (text: string) => new TextEncoder().encode(rawEmail({ from: "a@b.com", to: "x@shellmail.ai", subject: "S", text })).buffer as ArrayBuffer;
const base = { from_address: "a@b.com", from_name: null, subject: "S", received_at: "2026-12-29T00:00:00.000Z", otp_code: null, otp_link: null };

describe("export-back", () => {
  it("fills named parameters and refuses unknown ones", () => {
    expect(fill("SELECT :a, :b", { a: "it's", b: null })).toBe("SELECT 'it''s', NULL;");
    expect(() => fill("SELECT :nope", {})).toThrow("unknown parameter :nope");
  });

  it("writes post-cutover mail with its parsed body, then the deletions users made", async () => {
    const { sql, report } = await buildExportBack(
      {
        mail: [{ id: "em_1", address: "x@shellmail.ai", ...base, raw: raw("hello v1") }, { id: "em_2", address: "x@shellmail.ai", ...base, raw: null }],
        sent: [{ id: "snt_1", address: "x@shellmail.ai", to_address: "u@e.com", subject: "s", body_text: "b", body_html: null, created_at: "t", message_id_header: "<m>" }],
        deletions: [{ kind: "mail", ref: "abc" }, { kind: "address", ref: "y@shellmail.ai" }],
      },
      templates,
    );
    expect(sql[0]).toMatch(/^INSERT INTO mail \(id, addr, subj, body\) VALUES \('em_1', 'x@shellmail.ai', 'S', 'hello v1\s*'\);$/);
    expect(sql[1]).toContain("NULL);");
    expect(sql.slice(2)).toEqual(["DELETE FROM mail WHERE id = 'abc';", "DELETE FROM addrs WHERE addr = 'y@shellmail.ai';"]);
    expect(report).toEqual({ tokens_disabled: 0, mail: 2, mail_without_body: 1, sent: 0, deletions: 2, skipped_templates: ["sent_insert"] });
  });

  it("disables in v1 every token v2 revoked, replaced, lowered or suspended, and lists those addresses", async () => {
    const state = (address: string, o: object = {}) => ({ address, revoked_at: null, v2_changed_at: null, send_suspended_at: null, profile: "full", ...o });
    const tokens = [
      state("same@shellmail.ai"),
      state("revoked@shellmail.ai", { revoked_at: "t" }),
      state("lowered@shellmail.ai", { profile: "sandbox", v2_changed_at: "t" }),
      state("suspended@shellmail.ai", { send_suspended_at: "t" }),
      state("gone@shellmail.ai", { profile: null }),
      state("deleted@shellmail.ai", { revoked_at: "t" }),
    ];
    const input = { mail: [], sent: [], deletions: [{ kind: "address", ref: "deleted@shellmail.ai" }], tokens };
    await expect(buildExportBack(input, templates)).rejects.toThrow(/disable_token is required/);
    const { sql, mustRecover, report } = await buildExportBack(input, { ...templates, disable_token: "UPDATE addrs SET token = 'off' WHERE addr = :address" });
    expect(mustRecover).toEqual(["revoked@shellmail.ai", "lowered@shellmail.ai", "suspended@shellmail.ai", "gone@shellmail.ai"]);
    expect(sql.slice(0, 4)).toEqual(mustRecover.map((a) => `UPDATE addrs SET token = 'off' WHERE addr = '${a}';`));
    // A deleted address is deleted, not disabled.
    expect(sql.at(-1)).toBe("DELETE FROM addrs WHERE addr = 'deleted@shellmail.ai';");
    expect(report.tokens_disabled).toBe(4);
  });
});
```

```js
// node --test scripts/*.test.mjs (not run by vitest)
// The rollback CLI end to end over an invented v2 database.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "export-back-"));
const v2 = join(dir, "v2.sqlite");
const db = new DatabaseSync(v2);
for (const f of readdirSync("migrations").sort()) db.exec(readFileSync(join("migrations", f), "utf8"));
// The migration's ids: stableId("tok", address). Computed by the CLI's own helper.
const { stableId } = await import("../src/lib/crypto.ts");
const CUT = "2026-12-28T00:00:00.000Z";
db.prepare("INSERT INTO owners (id, email, owner_key_hash, created_at) VALUES ('own_1', 'o@example.com', 'unset:own_1', ?)").run(CUT);
for (const [local, revoked] of [["kept", null], ["recovered", "2026-12-29T00:00:00.000Z"]]) {
  const address = `${local}@shellmail.ai`;
  const tok = await stableId("tok", address);
  db.prepare("INSERT INTO tokens (id, owner_id, token_hash, profile, created_at, revoked_at) VALUES (?, 'own_1', ?, 'full', ?, ?)").run(tok, `h-${local}`, CUT, revoked);
  db.prepare("INSERT INTO inboxes (id, owner_id, assigned_token, address, keep, created_at, origin) VALUES (?, 'own_1', ?, ?, 1, ?, 'v1')").run(`ibx_${local}`, tok, address, CUT);
}
db.close();
const mapping = join(dir, "mapping.json");
writeFileSync(mapping, JSON.stringify({
  token_format: "sha256_hex",
  queries: { addresses: "SELECT 1" },
  export_back: { mail_insert: "INSERT INTO mail VALUES (:id, :address)", disable_token: "UPDATE addrs SET token = 'off' WHERE addr = :address" },
}));
const raw = join(dir, "raw");
mkdirSync(raw);

const run = (...args) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/export-back.mjs", "--v2", v2, "--since", CUT, ...args], { encoding: "utf8" });

test("disables the v1 tokens v2 replaced, lists them in a 0600 file, and prints counts only", () => {
  const out = join(dir, "export.sql");
  const r = run("--raw-dir", raw, "--mapping", mapping, "--out", out);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readFileSync(out, "utf8").trim().split("\n"), ["UPDATE addrs SET token = 'off' WHERE addr = 'recovered@shellmail.ai';"]);
  assert.equal(readFileSync(`${out}.must-recover`, "utf8"), "recovered@shellmail.ai\n");
  assert.equal(statSync(`${out}.must-recover`).mode & 0o777, 0o600);
  const report = JSON.parse(r.stdout);
  assert.equal(report.tokens_disabled, 1);
  assert.equal(report.must_recover, 1);
  assert.ok(!r.stdout.includes("@shellmail.ai\""), "no address on stdout");
});

test("refuses to run without a disable_token template when there is a token to disable", () => {
  const m2 = join(dir, "m2.json");
  writeFileSync(m2, JSON.stringify({ token_format: "sha256_hex", queries: { addresses: "SELECT 1" }, export_back: { mail_insert: "SELECT :id" } }));
  const r = run("--raw-dir", raw, "--mapping", m2, "--out", join(dir, "x.sql"));
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /disable_token is required/);
});
```

Run: `npx vitest run test/export-back.test.ts && npm run test:scripts`
Expected: FAIL, `scripts/lib/export-back` not found.

- [ ] **Step 2: Implement**

```ts
// scripts/lib/export-back.ts
// For a rollback to v1 (docs/cutover-runbook.md): what migrated addresses received and sent in v2 after
// cutover, and what their users deleted, as statements for v1's database. Best effort and lossy by design
// (spec section 13): read flags, tokens reissued in v2 and everything v2-only are not carried back.
// One thing must not be lossy: a v1 token that v2 revoked, replaced, lowered or suspended still works in v1's
// database. Each one gets the disable_token statement and its address goes on the must-recover list, so a
// rollback never revives a token its owner meant to stop.
import { parseEmail } from "../../src/inbound/parse.ts";
import { stableId } from "../../src/lib/crypto.ts";
import { literal, type Param } from "./sql.ts";
import type { Mapping } from "./v1-rows.ts";

export interface V2Mail {
  id: string;
  address: string;
  from_address: string | null;
  from_name: string | null;
  subject: string | null;
  received_at: string;
  otp_code: string | null;
  otp_link: string | null;
  raw: ArrayBuffer | null; // the R2 object, when it was fetched
}

export interface V2Sent {
  id: string;
  address: string;
  to_address: string;
  subject: string;
  body_text: string | null;
  body_html: string | null;
  created_at: string;
  message_id_header: string;
}

// A migrated address's original token as v2 holds it now (EXPORT_QUERIES.v1_tokens).
export interface V2TokenState {
  address: string;
  revoked_at: string | null;
  v2_changed_at: string | null;
  send_suspended_at: string | null;
  profile: string | null; // null: the token row is gone
}

export interface ExportReport {
  tokens_disabled: number;
  mail: number;
  mail_without_body: number;
  sent: number;
  deletions: number;
  skipped_templates: string[];
}

// Fills :name parameters. Every name must be known, so a typo in a template fails here, not in v1's database.
export function fill(template: string, values: Record<string, Param>): string {
  const sql = template.replace(/:([a-z_][a-z0-9_]*)/gi, (_, name: string) => {
    if (!(name in values)) throw new Error(`unknown parameter :${name}`);
    return literal(values[name]!);
  });
  return `${sql.trim().replace(/;$/, "")};`;
}

// Changed in v2 in a way v1 cannot express: v1 must stop accepting it.
export const mustDisable = (t: V2TokenState) =>
  t.profile === null || t.revoked_at !== null || t.v2_changed_at !== null || t.send_suspended_at !== null || t.profile !== "full";

export async function buildExportBack(
  input: { mail: V2Mail[]; sent: V2Sent[]; deletions: { kind: string; ref: string }[]; tokens?: V2TokenState[] },
  templates: NonNullable<Mapping["export_back"]>,
): Promise<{ sql: string[]; mustRecover: string[]; report: ExportReport }> {
  const sql: string[] = [];
  const report: ExportReport = { tokens_disabled: 0, mail: 0, mail_without_body: 0, sent: 0, deletions: 0, skipped_templates: [] };
  const deleted = new Set(input.deletions.filter((d) => d.kind === "address").map((d) => d.ref));
  // Addresses deleted in v2 go with delete_address below; every other changed token is disabled first.
  const mustRecover = (input.tokens ?? []).filter((t) => mustDisable(t) && !deleted.has(t.address)).map((t) => t.address);
  if (mustRecover.length && !templates.disable_token) {
    throw new Error("mapping.export_back.disable_token is required: v2 revoked or changed tokens that v1 would accept again");
  }
  for (const address of mustRecover) {
    sql.push(fill(templates.disable_token!, { address }));
    report.tokens_disabled++;
  }
  for (const m of input.mail) {
    let text: string | null = null;
    let html: string | null = null;
    if (m.raw) {
      try {
        const parsed = await parseEmail(m.raw);
        text = parsed.text;
        html = parsed.html;
      } catch {
        report.mail_without_body++;
      }
    } else {
      report.mail_without_body++;
    }
    sql.push(fill(templates.mail_insert, {
      id: m.id, address: m.address, from_addr: m.from_address, from_name: m.from_name, subject: m.subject,
      body_text: text, body_html: html, received_at: m.received_at, otp_code: m.otp_code, otp_link: m.otp_link,
    }));
    report.mail++;
  }
  if (input.sent.length && !templates.sent_insert) report.skipped_templates.push("sent_insert");
  for (const s of templates.sent_insert ? input.sent : []) {
    sql.push(fill(templates.sent_insert!, {
      id: s.id, address: s.address, to_addr: s.to_address, subject: s.subject, body_text: s.body_text,
      body_html: s.body_html, sent_at: s.created_at, message_id: s.message_id_header,
    }));
    report.sent++;
  }
  // Deletions last, so mail exported above for a deleted address goes too.
  for (const d of input.deletions) {
    const template = d.kind === "mail" ? templates.delete_mail : d.kind === "address" ? templates.delete_address : d.kind === "webhook" ? templates.delete_webhook : undefined;
    if (!template) {
      if (!report.skipped_templates.includes(`delete_${d.kind}`)) report.skipped_templates.push(`delete_${d.kind}`);
      continue;
    }
    sql.push(fill(template, d.kind === "mail" ? { v1_id: d.ref } : { address: d.ref }));
    report.deletions++;
  }
  return { sql, mustRecover, report };
}

// Read-only queries over a local copy of v2's database. Bind the cutover time to each ? (lost: three times).
export const EXPORT_QUERIES = {
  mail:
    "SELECT m.id, i.address, m.from_address, m.from_name, m.subject, m.received_at, m.r2_key, " +
    "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'code' AND e.ignored_reason IS NULL ORDER BY e.rank DESC LIMIT 1) AS otp_code, " +
    "(SELECT e.value FROM extractions e WHERE e.message_id = m.id AND e.kind = 'link' AND e.ignored_reason IS NULL ORDER BY e.rank DESC LIMIT 1) AS otp_link " +
    "FROM messages m JOIN inboxes i ON i.id = m.inbox_id WHERE i.origin = 'v1' AND i.deleted_at IS NULL AND m.received_at >= ? " +
    "AND NOT EXISTS (SELECT 1 FROM v1_bodies b WHERE b.message_id = m.id) ORDER BY m.received_at",
  sent:
    "SELECT s.id, i.address, s.to_address, s.subject, s.body_text, s.body_html, s.created_at, s.message_id_header FROM sent_messages s " +
    "JOIN inboxes i ON i.id = s.inbox_id WHERE i.origin = 'v1' AND s.created_at >= ? AND s.status != 'failed' ORDER BY s.created_at",
  deletions: "SELECT kind, ref FROM v1_deletions WHERE deleted_at >= ? ORDER BY deleted_at",
  // Every migrated address, deleted or not, for v1TokenPairs.
  v1_addresses: "SELECT address FROM inboxes WHERE origin = 'v1' ORDER BY address",
  // Bind: JSON [{"a": address, "t": migrated token id}] from v1TokenPairs.
  v1_tokens:
    "SELECT j.value ->> '$.a' AS address, t.revoked_at, t.v2_changed_at, t.send_suspended_at, t.profile " +
    "FROM json_each(?) j LEFT JOIN tokens t ON t.id = j.value ->> '$.t' ORDER BY 1",
  // Counts only, for the report: what a rollback cannot carry back.
  lost:
    "SELECT (SELECT COUNT(*) FROM audit_log WHERE action = 'v1.recover' AND ts >= ?) AS tokens_reissued_in_v2, " +
    "(SELECT COUNT(*) FROM owners WHERE created_at >= ? AND owner_key_hash NOT LIKE 'unset:%') AS v2_owners, " +
    "(SELECT COUNT(*) FROM inboxes WHERE origin = 'v2' AND created_at >= ?) AS v2_inboxes",
};

// The migration named each address's token stableId("tok", address) (scripts/lib/migrate.ts): those are the
// tokens v1 also holds.
export async function v1TokenPairs(addresses: string[]): Promise<string> {
  return JSON.stringify(await Promise.all(addresses.map(async (a) => ({ a, t: await stableId("tok", a) }))));
}
```

```js
// scripts/export-back.mjs
// Rollback helper. Reads a local copy of v2's database and the R2 objects of post-cutover mail, and writes
// SQL for v1's database. Never connects to anything; the owner reviews and applies the output.
//
//   1. List the R2 objects to fetch (prints a shell script of `wrangler r2 object get` commands):
//      node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> --print-fetch r2-objects
//   2. Build the SQL:
//      node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> \
//        --raw-dir r2-objects --mapping v1-mapping.json --out export-back.sql
//    It also writes export-back.sql.must-recover (mode 0600): the addresses whose v1 token the SQL disables,
//    because v2 had revoked, replaced, lowered or suspended it. Their users recover in v1 after the rollback.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { EXPORT_QUERIES, buildExportBack, v1TokenPairs } from "./lib/export-back.ts";
import { checkMapping } from "./lib/v1-rows.ts";

const { values: a } = parseArgs({
  options: {
    v2: { type: "string" }, since: { type: "string" }, "raw-dir": { type: "string" }, mapping: { type: "string" },
    out: { type: "string" }, "print-fetch": { type: "string" }, bucket: { type: "string", default: "shellmail-v2-mail" },
  },
});
if (!a.v2 || !a.since || Number.isNaN(Date.parse(a.since))) throw new Error("--v2 and an ISO --since (the cutover time) are required");
const since = new Date(a.since).toISOString();
const db = new DatabaseSync(a.v2, { readOnly: true });
const mail = db.prepare(EXPORT_QUERIES.mail).all(since);

if (a["print-fetch"]) {
  const dir = a["print-fetch"];
  console.log(`#!/bin/sh\nset -e\nmkdir -p ${dir}`);
  for (const m of mail) if (m.r2_key) console.log(`npx wrangler r2 object get '${a.bucket}/${m.r2_key}' --remote --file '${join(dir, m.r2_key.replaceAll("/", "_"))}'`);
  process.exit(0);
}
if (!a["raw-dir"] || !a.mapping || !a.out) throw new Error("--raw-dir, --mapping and --out are required");
const mapping = checkMapping(JSON.parse(readFileSync(a.mapping, "utf8")));
if (!mapping.export_back?.mail_insert) throw new Error("mapping.export_back.mail_insert is required");

const withRaw = mail.map((m) => {
  const file = m.r2_key ? join(a["raw-dir"], m.r2_key.replaceAll("/", "_")) : null;
  const raw = file && existsSync(file) ? new Uint8Array(readFileSync(file)).buffer : null;
  return { ...m, raw };
});
const pairs = await v1TokenPairs(db.prepare(EXPORT_QUERIES.v1_addresses).all().map((r) => r.address));
const { sql, mustRecover, report } = await buildExportBack(
  {
    mail: withRaw, sent: db.prepare(EXPORT_QUERIES.sent).all(since), deletions: db.prepare(EXPORT_QUERIES.deletions).all(since),
    tokens: db.prepare(EXPORT_QUERIES.v1_tokens).all(pairs),
  },
  mapping.export_back,
);
writeFileSync(a.out, sql.join("\n") + "\n", { mode: 0o600 });
writeFileSync(`${a.out}.must-recover`, mustRecover.join("\n") + (mustRecover.length ? "\n" : ""), { mode: 0o600 });
// Counts only on stdout: the addresses stay in the 0600 file.
console.log(JSON.stringify({ ...report, ...db.prepare(EXPORT_QUERIES.lost).get(since, since, since), statements: sql.length, out: a.out, must_recover: mustRecover.length }, null, 2));
```

- [ ] **Step 3: Run the tests**

Run: `npx vitest run test/export-back.test.ts && npm run test:scripts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add scripts/lib/export-back.ts scripts/export-back.mjs test/export-back.test.ts scripts/export-back.test.mjs
git commit -m "feat: lossy export-back to v1 that disables tokens v2 stopped

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 19: Deploy guard, dry run and deploy notes

**Files:**
- Create: `test/deploy-config.test.ts`, `test/raw.d.ts`
- Modify: `docs/deploy.md`, `docs/follow-ups.md`

- [ ] **Step 1: Write the guard**

```ts
// test/deploy-config.test.ts
// shellmail.ai's routing is changed by the owner at cutover, by hand (docs/cutover-runbook.md), never by a
// deploy. This fails if anyone adds a route or custom domain to the Worker config.
import { expect, it } from "vitest";
import raw from "../wrangler.jsonc?raw";

const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as Record<string, any>;
const envs = [config, ...Object.values(config.env ?? {})] as Record<string, any>[];

it("declares no routes or custom domains in any environment", () => {
  for (const e of envs) {
    expect(e.routes, e.name).toBeUndefined();
    expect(e.route, e.name).toBeUndefined();
  }
});

it("keeps staging off shellmail.ai itself", () => {
  expect(config.env.staging.vars.DOMAIN).not.toBe("shellmail.ai");
});
```

```ts
// test/raw.d.ts
// Vite's ?raw imports (test/deploy-config.test.ts reads wrangler.jsonc this way).
declare module "*?raw" {
  const content: string;
  export default content;
}
```

Run: `npx vitest run test/deploy-config.test.ts && npm run typecheck`
Expected: PASS (`wrangler.jsonc` has no routes today; the test keeps it that way).

- [ ] **Step 2: Dry-run every Worker**

```bash
npx wrangler deploy --dry-run --outdir /tmp/shellmail-v2-dist
npx wrangler deploy --dry-run --env staging --outdir /tmp/shellmail-v2-dist-staging
(cd canary && npx wrangler deploy --dry-run --outdir /tmp/shellmail-v2-canary)
```

Expected: each lists its bindings and ends with `--dry-run: exiting now.` Nothing is uploaded.

- [ ] **Step 3: Notes for the owner**

In `docs/deploy.md`, the Phase 2 section (migration 0012, secrets, send caps and Resend capacity, kill switch, Full-token policy, numbering):

```markdown
## Phase 2 (v1 adapter, Outbound, migration)

- Phase 2: apply D1 migration 0012 before deploying the Worker: the v1 adapter, Outbound and the inbound thread ids use its tables and columns.
- Phase 2 secrets (owner-run, `npx wrangler secret put <NAME>`): `RESEND_API_KEY` (already needed for owner codes; now also for Full-token sending) and `RESEND_WEBHOOK_SECRET` (the signing secret of the Resend webhook to `/internal/resend/events`). Without the second, bounces are not tracked and no token is suspended automatically.
- Sending from an address needs its domain verified with Resend (`shellmail.ai` for production; staging's `v2test.shellmail.ai` separately). Production uses the same Resend account as v1, so reputation and suppression lists carry over.
- Send limits, on top of each token's plan quota (all optional vars): `SEND_OWNER_DAILY_CAP` (default 200 a rolling 24 hours per owner, across all their Full tokens) and `SEND_GLOBAL_DAILY_CAP` (default 500 across the server). Over either: `429 send_capacity_reached`. **Capacity**: owner code mail and Full-token sends share the Resend plan's daily allowance, so set `SEND_GLOBAL_DAILY_CAP` to at most the allowance minus `OWNER_MAIL_DAILY_CAP` (Resend Free: 100 a day in all, so 20 with the default owner cap; Pro: for example 3000 and 1500).
- Kill switch: `SEND_DISABLED=on` (var or secret) refuses every Full-token send with `503 sending_disabled`. Owner code mail is not affected.
- Who may create new Full tokens: `FULL_TOKEN_POLICY` is `operator` (default: only owners with `owners.full_tokens_allowed = 1`, set for every migrated owner and otherwise by an operator SQL update) or `age:N` (owners at least N days old). Others get `403 full_not_enabled`.
- v1 recover spends the owner-mail budget (`OWNER_MAIL_DAILY_CAP`) like v2 recover, keys its rate limits with `RATE_KEY_SECRET`, and never mails a reserved domain.
- Migration numbering: 0010 and 0011 are reserved for Stage A (no-signup inbox), which is built in parallel; Phase 2 is 0012. If Stage A lands later or takes other numbers, renumber before merging so the files apply in order.
- Routes and custom domains are never put in `wrangler.jsonc` (`test/deploy-config.test.ts` enforces it). shellmail.ai's routing is changed by hand at cutover: `docs/cutover-runbook.md`.
```

Append to `docs/follow-ups.md`:

```markdown
## Phase 2 (v1 adapter, Outbound, migration)
- A keep inbox still defers all mail at 2,000 held messages. Migrated addresses keep 7 days of mail, which bounds it in practice; count-based eviction stays open (a flood could then flush real mail instead).
- `GET /api/mail/:id` parses the raw message on every read (postal-mime). Fine at v1's volume; cache the parsed text in D1 if reads grow.
- Search reaches bodies through `search_text` (first 20,000 lowercased characters of the visible text part, for Full-token keep inboxes only) and `instr`, which scans. Fine at v1's volume; move to FTS5 if search gets slow.
- `v1_reserved_names` is permanent: a name freed by a v1 user is never reusable. Revisit if a user asks for their old name back (an owner-run delete of the row).
- Webhook deliveries are one attempt with no retry queue; add Queues-based retries with the owner webhooks of phase 4.
- Resend: confirm in staging that a custom `Message-ID` header is kept (threading of replies to sent mail depends on it).
- Recover replacements: a pending replacement token is cleaned up only by a later recover, a delete, or a revoke. Add a 7-day expiry if pending rows pile up.
- Unsuspending a token after bounces is an operator SQL update (`UPDATE tokens SET send_suspended_at = NULL WHERE id = ?`); give it an owner or operator endpoint if it is ever needed twice.
- `GET /v2/emails/{id}/raw` answers `body_discarded` for mail copied from v1, which has no raw message; say "copied from v1" instead.
```

- [ ] **Step 4: Commit**

```bash
git add test/deploy-config.test.ts test/raw.d.ts docs/deploy.md docs/follow-ups.md
git commit -m "test: no routes in wrangler.jsonc; phase 2 deploy notes

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 20: Canary v1 mode

Phase 1.5's canary checks only Sandbox paths. After cutover the owner also runs it in `v1` mode: a Full `sm_` token of an owner-run address mails itself through Resend and must get the code back through `GET /api/mail/otp` from a verified sender, then deletes the email. Secrets (`CANARY_V1_TOKEN`) and the deploy are owner-run (runbook C10).

**Files:**
- Modify: `canary/src/canary.ts`, `canary/test/canary.test.ts`

- [ ] **Step 1: Write the failing tests**

Append to `canary/test/canary.test.ts`:

```ts
describe("v1 mode", () => {
  const v1env: CanaryEnv = { ...base, CANARY_MODE: "v1", CANARY_AGENT_TOKEN: undefined, CANARY_V1_TOKEN: "sm_V1_SECRET", V1_ADDRESS: "canary-v1@shellmail.ai" };
  // A fake v1 API: /api/mail/otp answers with whatever the last email had.
  function v1world(answer: (code: string) => Record<string, unknown>) {
    const calls: { method: string; url: URL; auth: string | null }[] = [];
    let last: Record<string, unknown> = { found: false };
    const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      calls.push({ method: init.method ?? "GET", url, auth: new Headers(init.headers).get("Authorization") });
      if (url.host === "api.resend.com") {
        last = answer(/\b(\d{6})\b/.exec(JSON.parse(String(init.body)).text)![1]!);
        return new Response("{}", { status: 200 });
      }
      if (url.host === "heartbeat.test") return new Response("{}", { status: 200 });
      if (url.pathname === "/api/mail/otp") return new Response(JSON.stringify(last), { status: 200 });
      if (init.method === "DELETE") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response("{}", { status: 404 });
    };
    const timeout = (ms: number) => Object.assign(new AbortController().signal, { timeoutMs: ms });
    let t = 0;
    return { calls, deps: { fetch: fetch as typeof globalThis.fetch, now: () => (t += 500), code: () => "246810", sleep: async () => {}, timeout } };
  }

  it("fetches the code through GET /api/mail/otp with the sm_ token, then deletes the email", async () => {
    const w = v1world((code) => ({ found: true, code, email_id: "em_aaaaaaaaaaaaaaaa", sender_verified: true }));
    const result = await runCanary(v1env, w.deps);
    expect(result).toMatchObject({ ok: true, mode: "v1", stage: null, delete_failed: false });
    expect(w.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "POST /emails", "GET /api/mail/otp", "DELETE /api/mail/em_aaaaaaaaaaaaaaaa", "GET /api/v1/heartbeat/HB_SECRET",
    ]);
    expect(w.calls.filter((c) => c.url.host === "api.test").every((c) => c.auth === "Bearer sm_V1_SECRET")).toBe(true);
    expect(w.calls[1]!.url.searchParams.get("from")).toBe("shellmail.ai");
  });

  it("fails on an unverified sender, a wrong code, or nothing at all", async () => {
    expect((await runCanary(v1env, v1world((code) => ({ found: true, code, email_id: "em_x", sender_verified: false })).deps)).stage).toBe("untrusted");
    expect((await runCanary(v1env, v1world(() => ({ found: true, code: "111111", email_id: "em_x", sender_verified: true })).deps)).stage).toBe("match");
    expect((await runCanary(v1env, v1world(() => ({ found: false })).deps)).stage).toBe("wait");
    expect((await runCanary({ ...v1env, CANARY_V1_TOKEN: undefined }, v1world(() => ({})).deps)).stage).toBe("config");
  });
});
```

Run: `npx vitest run canary`
Expected: FAIL, mode `v1` falls back to fresh.

- [ ] **Step 2: Implement**

```diff
diff --git a/canary/src/canary.ts b/canary/src/canary.ts
--- a/canary/src/canary.ts
+++ b/canary/src/canary.ts
@@ -4,7 +4,7 @@
 // URL). Logs only pass/fail, the failing step, the latency and the attempts: never a token, key, address or code.
 
 export interface CanaryEnv {
-  CANARY_MODE: string; // "fresh" or "fixed"
+  CANARY_MODE: string; // "fresh", "fixed" or "v1"
   API_BASE: string;
   FROM_ADDRESS: string;
   FROM_DOMAIN: string;
@@ -12,13 +12,17 @@ export interface CanaryEnv {
   CANARY_AGENT_TOKEN?: string;
   RESEND_API_KEY?: string;
   HEARTBEAT_URL?: string;
+  // v1 mode (after cutover): a migrated-style Full sm_ token and its address. The check goes through the v1
+  // path old clients use, GET /api/mail/otp.
+  CANARY_V1_TOKEN?: string;
+  V1_ADDRESS?: string;
 }
 
 export type Stage = "config" | "create" | "cursor" | "send" | "wait" | "untrusted" | "match" | "delete" | "heartbeat" | "internal";
 
 export interface CanaryResult {
   ok: boolean;
-  mode: "fresh" | "fixed";
+  mode: Mode;
   stage: Stage | null;
   latency_ms: number | null;
   attempts: number;
@@ -34,6 +38,8 @@ export interface Deps {
   timeout: (ms: number) => AbortSignal;
 }
 
+type Mode = "fresh" | "fixed" | "v1";
+
 const RESEND_URL = "https://api.resend.com/emails";
 const WAIT_S = 60;
 const FIXED_WAITS = 2; // list_emails waits per attempt in fixed mode
@@ -84,14 +90,49 @@ async function request(
   return { status: res.status, json };
 }
 
-const configured = (env: CanaryEnv, mode: "fresh" | "fixed") =>
-  Boolean(env.CANARY_AGENT_TOKEN && env.RESEND_API_KEY && env.HEARTBEAT_URL && env.API_BASE && env.FROM_DOMAIN && env.FROM_ADDRESS) &&
-  (mode === "fresh" || Boolean(env.FIXED_INBOX_ID));
+const configured = (env: CanaryEnv, mode: Mode) =>
+  Boolean(env.RESEND_API_KEY && env.HEARTBEAT_URL && env.API_BASE && env.FROM_DOMAIN && env.FROM_ADDRESS) &&
+  (mode === "v1" ? Boolean(env.CANARY_V1_TOKEN && env.V1_ADDRESS) : Boolean(env.CANARY_AGENT_TOKEN) && (mode === "fresh" || Boolean(env.FIXED_INBOX_ID)));
 
 // One check. Returns the failing stage (null on success) and the send-to-fetch latency.
 type Outcome = { stage: Stage | null; latency: number | null; deleteFailed: boolean };
 
-async function check(env: CanaryEnv, mode: "fresh" | "fixed", deps: Deps): Promise<Outcome> {
+const V1_WAIT_MS = 30_000;
+
+// v1 mode: mail the Full token's own address and fetch the code with GET /api/mail/otp, as v1 clients do, then
+// delete that email so the address stays small. Passes only for this run's code from a verified sender.
+async function checkV1(env: CanaryEnv, deps: Deps): Promise<Outcome> {
+  const headers = { Authorization: `Bearer ${env.CANARY_V1_TOKEN}`, "Content-Type": "application/json" };
+  let latency: number | null = null;
+  try {
+    const code = deps.code();
+    const since = new Date(deps.now() - 1000).toISOString();
+    await request(deps, "send", RESEND_URL, {
+      method: "POST",
+      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
+      body: JSON.stringify({ from: env.FROM_ADDRESS, to: [env.V1_ADDRESS], subject: "ShellMail canary", text: `Your ShellMail verification code is ${code}.` }),
+    });
+    const sentAt = deps.now();
+    const query = `since=${encodeURIComponent(since)}&from=${encodeURIComponent(env.FROM_DOMAIN)}&timeout=${V1_WAIT_MS}`;
+    let r: { json: any } = { json: null };
+    for (let i = 0; i < 2 && !r.json?.found; i++) {
+      r = await request(deps, "wait", `${env.API_BASE}/api/mail/otp?${query}`, { method: "GET", headers }, [200], V1_WAIT_MS + REQUEST_TIMEOUT_MS);
+    }
+    if (!r.json?.found) throw new Failed("wait");
+    if (r.json.sender_verified !== true) throw new Failed("untrusted");
+    latency = deps.now() - sentAt;
+    if (r.json.code !== code) throw new Failed("match");
+    const id = String(r.json.email_id ?? "");
+    const deleteFailed = !/^em_[a-z2-7]{16}$/.test(id) ||
+      (await request(deps, "delete", `${env.API_BASE}/api/mail/${id}`, { method: "DELETE", headers }).then(() => false, () => true));
+    return { stage: null, latency, deleteFailed };
+  } catch (error) {
+    return { stage: error instanceof Failed ? error.stage : "internal", latency, deleteFailed: false };
+  }
+}
+
+async function check(env: CanaryEnv, mode: Mode, deps: Deps): Promise<Outcome> {
+  if (mode === "v1") return checkV1(env, deps);
   const headers = { Authorization: `Bearer ${env.CANARY_AGENT_TOKEN}`, "Content-Type": "application/json" };
   const api = (stage: Stage, method: string, path: string, opts: { body?: unknown; ok?: number[]; wait?: number } = {}) =>
     request(
@@ -181,7 +222,7 @@ async function check(env: CanaryEnv, mode: "fresh" | "fixed", deps: Deps): Promi
 }
 
 export async function runCanary(env: CanaryEnv, deps: Deps = defaultDeps): Promise<CanaryResult> {
-  const mode = env.CANARY_MODE === "fixed" ? "fixed" : "fresh";
+  const mode: Mode = env.CANARY_MODE === "fixed" ? "fixed" : env.CANARY_MODE === "v1" ? "v1" : "fresh";
   let outcome: Outcome = { stage: "config", latency: null, deleteFailed: false };
   let attempts = 0;
   if (configured(env, mode)) {
```

- [ ] **Step 3: Run the tests and the dry run**

Run: `npx vitest run canary && (cd canary && npx wrangler deploy --dry-run --outdir /tmp/shellmail-v2-canary)`
Expected: PASS; dry run clean.

- [ ] **Step 4: Commit**

```bash
git add canary/src/canary.ts canary/test/canary.test.ts
git commit -m "feat(canary): v1 mode through GET /api/mail/otp with a Full token

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 21: Cutover runbook and user notice

Documents only. Every step in them is owner-run. The runbook adds, beyond the switch itself: an inventory of v1's `/api/*` paths and of how v1 is attached (route, custom domain or Pages); exact routing rules for `shellmail.ai` and `www.`; the same Resend account; a separate staging domain; reserved names loaded in production a week ahead; a freeze of v1's account-changing paths (routed to v2) before the export; pre-checks and re-checks after the delta; monitoring through the Phase 1.5 metrics and Sentry during the window; a kill switch; and a rollback that disables tokens v2 stopped, stops or purges v2, and notes `d1 execute` atomicity. The notice goes to every migrated user and covers retention, bounce suspension, webhook changes (dropped http webhooks included), search and archive behavior, recover's first-use rule and what a rollback disables.

**Files:**
- Create: `docs/cutover-runbook.md`, `docs/notices/2026-12-v2-cutover.md`

- [ ] **Step 1: Write the runbook**

````markdown
# Cutover runbook: shellmail.ai from v1 to v2

Every step here is **OWNER-RUN**: done by hand by the owner, never by an agent or a deploy. Code never changes shellmail.ai's routing (`test/deploy-config.test.ts` fails if a route is added to `wrangler.jsonc`). The zone's Email Routing catch-all stays on v1 until step C6. Any write to v1 production (freeze, rollback export) is in this file only, with a Time Travel bookmark taken first.

Times are UTC. Write each one down as you go: `FREEZE_AT` and `CUTOVER_AT` are needed later.

## A. Before (T-7 days or more)

- [ ] A1. Staging rehearsal passed (plan Task 22): migration report reviewed, pre-check all 0, contract runner all PASS with `--allow-send --allow-destroy`, the published v1 clients (B5) work against staging, `docs/staging-report-phase2.md` committed.
- [ ] A2. **Inventory v1's surface** (dashboard, read-only). How is v1 attached to shellmail.ai: Workers route(s) ___, a Workers custom domain ___, or Pages ___? List every path v1 serves under `/api/*` (from v1's published docs plus anything the dashboard's route list or analytics show): ___. Any `/api/*` path not in docs/v1-contract.md would go to v2 and 404 there: decide each one (serve it, or keep a route to v1) before C6.
- [ ] A3. **Routing plan written down** (filled in from A2), exact patterns, for both `shellmail.ai` and `www.shellmail.ai`:
  - to v2: `shellmail.ai/api/*`, `shellmail.ai/v2/*`, `shellmail.ai/health`, `shellmail.ai/internal/*`, and the same four on `www.shellmail.ai` if www serves v1's API today (otherwise www is left alone);
  - stays on v1: everything else (homepage, `llms.txt`, `openapi.json`, `/.well-known/*`) until decision D9;
  - if v1 is a **custom domain** (not a route), a more specific route does not override it: v1 must first become a route (`shellmail.ai/*` to v1) in a separate, tested change, or the v2 paths cannot be split off. Decide before going on.
- [ ] A4. Open decisions in the Phase 2 plan answered (at least D1, D2, D5, D9, D13).
- [ ] A5. Planning counts (docs/migration.md, step 2) recorded here: addresses ___ live, owners ___, plans ___, webhooks ___ (non-https ___), mail last 7 days ___, active last 30 days ___, held names ___, recovery emails on our domains ___, duplicates ___ (must be 0).
- [ ] A6. Every `skipped` reason and `notes` count in the staging report has a decision; affected users are listed (privately, not in the repo) to be written to individually.
- [ ] A7. Production resources exist: D1 `shellmail-v2` (id in `wrangler.jsonc`), R2 `shellmail-v2-mail`; `npx wrangler d1 migrations apply shellmail-v2 --remote` done (through 0012; 0010-0011 are Stage A's).
- [ ] A8. **Reserved names loaded in production** now, before anyone can choose a v1 name in v2: build `v2-names.sql` (docs/migration.md, step 5) and `npx wrangler d1 execute shellmail-v2 --remote --file v2-names.sql`. Rebuild and re-apply it at C1 and C7 (held names change).
- [ ] A9. **Resend**: v2 sends with the **same Resend account** (and the same verified `shellmail.ai` sending domain) that v1 uses, so DKIM, reputation and suppression lists carry over. Secrets on the production Worker: `npx wrangler secret put RESEND_API_KEY`, `npx wrangler secret put RESEND_WEBHOOK_SECRET`. A Resend webhook to `https://shellmail.ai/internal/resend/events` for `email.bounced` and `email.complained`; its signing secret is `RESEND_WEBHOOK_SECRET`. v1's own Resend webhook stays until section E.
- [ ] A10. **Send capacity** (docs/deploy.md, "Phase 2"): Resend plan's daily allowance ___; `OWNER_MAIL_DAILY_CAP` ___; `SEND_GLOBAL_DAILY_CAP` set to at most the allowance minus `OWNER_MAIL_DAILY_CAP` = ___; `SEND_OWNER_DAILY_CAP` ___. `FULL_TOKEN_POLICY` = `operator` (default) unless D13 says otherwise.
- [ ] A11. `npx wrangler deploy --dry-run` clean on the release commit; `npm test`, `npm run test:scripts` and `npm run typecheck` pass.
- [ ] A12. The user notice (`docs/notices/2026-12-v2-cutover.md`) sent to **every** migrated address's recovery email (not only active ones), individually, with the date filled in. Addresses whose recovery email is on a ShellMail domain cannot be mailed: list them for the homepage notice (D9).
- [ ] A13. Back up v1: `npx wrangler d1 time-travel info $V1_DB` and record the bookmark: ___.

## B. Deploy v2 production (T-1 day)

- [ ] B1. `npx wrangler deploy` (production). No routes: it serves only its workers.dev URL.
- [ ] B2. `curl https://shellmail-v2.<account>.workers.dev/health` → `{"ok":true,"service":"shellmail","status":"ok","domain":"shellmail.ai"}`.
- [ ] B3. Sentry and metrics (docs/monitoring-setup.md) receive events from production: one `GET /health` and one refused token show in the dashboards.
- [ ] B4. Staging uses a **second domain** (`v2test.shellmail.ai` or another zone), never `shellmail.ai`: staging's `DOMAIN`, Email Routing and Resend sending domain are that domain's.
- [ ] B5. **Published v1 clients against staging** (black box: run from npm, never read). Use the staging test token from the redacted build, in a scratch directory with no `~/.shellmail` config, and record each line PASS, FAIL or SKIP (with why):
  ```bash
  export SHELLMAIL_API_URL=https://<staging host> SHELLMAIL_TOKEN=<staging test token>
  npx -y shellmail@1 status
  npx -y shellmail@1 inbox && npx -y shellmail@1 inbox -u
  npx -y shellmail@1 otp -w 30                       # mail the test address from a DKIM-signing account meanwhile
  npx -y shellmail@1 read <id> && npx -y shellmail@1 search --otp
  npx -y shellmail@1 send <test address> -s "b5" -b "b5" && npx -y shellmail@1 sent
  npx -y shellmail@1 reply <id> -b "b5 reply"
  npx -y shellmail@1 webhook -s https://hooks.example.com/b5
  ```
  `shellmail-mcp@1`: start it with the same two env vars under an MCP inspector (`npx -y @modelcontextprotocol/inspector npx -y shellmail-mcp@1`) and call `shellmail_inbox`, `shellmail_otp`, `shellmail_read`, `shellmail_send`, `shellmail_search`, `shellmail_sent`, `shellmail_threads`, `shellmail_thread`, `shellmail_mark_read`, `shellmail_delete` (confirm: true).
  `@shellmail/sdk@1` (README API, `baseUrl` option), in a scratch `npm i @shellmail/sdk@1`:
  ```bash
  node --input-type=module -e '
    import { ShellMail } from "@shellmail/sdk";
    const m = new ShellMail({ token: process.env.SHELLMAIL_TOKEN, baseUrl: process.env.SHELLMAIL_API_URL });
    console.log((await m.inbox({ limit: 5 })).unread_count);
    console.log((await m.getOtp({ timeout: 30 })).found);
    console.log((await m.search({ q: "b5", limit: 20 })).count);'
  ```
  Any FAIL blocks cutover: fix v2 (and add the case to `test/v1-contract/contract.ts`), never the client.

## C. Cutover (T0, a quiet hour)

- [ ] C0. **Freeze v1 account writes.** Add routes to `shellmail-v2` for v1's account-changing paths first: `shellmail.ai/api/recover`, `shellmail.ai/api/addresses*`, `shellmail.ai/api/webhook`, `shellmail.ai/api/auth/verify-recovery/*` (and the www forms per A3). Until C2 they answer from v2, where nothing is migrated yet: recover answers its usual 200 and sends nothing, signup is 410, webhook calls 401. Record `FREEZE_AT` = ___. From here no v1 token, plan or webhook can change in v1, so the export at C1 is final for them; only mail keeps arriving at v1 until C6.
- [ ] C1. Export v1 and build the import (docs/migration.md, steps 3 and 5, production form), and `v2-names.sql` again. Report: addresses ___, owners ___, mail ___, skipped ___, notes ___.
- [ ] C2. Pre-check (docs/migration.md, step 5b): every count 0. Then `npx wrangler d1 execute shellmail-v2 --remote --file v2-names.sql` and `... --file v2-import.sql`. A failure is a collision or a partial batch: see "Atomicity" in docs/migration.md. Fix, re-run the same file.
- [ ] C3. Checks (docs/migration.md, step 7): all as expected.
- [ ] C4. Contract, read-only part, on workers.dev with the test token (no `--allow-send`: mail does not reach v2 yet):
  `SHELLMAIL_TOKEN=<test token> node --experimental-strip-types --no-warnings scripts/v1-contract.mjs --base https://shellmail-v2.<account>.workers.dev --address contract-prod@shellmail.ai` → all PASS or SKIP.
- [ ] C5. Record `CUTOVER_AT` = ___ (UTC, to the second).
- [ ] C6. Switch, in the dashboard, exactly the A3 plan:
  - Email Routing catch-all → Worker `shellmail-v2`.
  - Workers routes to `shellmail-v2`: `shellmail.ai/api/*`, `shellmail.ai/v2/*`, `shellmail.ai/health`, `shellmail.ai/internal/*` (+ www per A3). The more specific routes win over v1's `shellmail.ai/*`.
- [ ] C7. Delta: rebuild `v2-names.sql` and the import from a fresh export (C1), pre-check (C2), apply both. It adds mail that reached v1 before C6 and refreshes any v1 row v2 has not changed. **Re-run the step 7 checks** with the delta report's numbers.
- [ ] C8. Full contract on shellmail.ai: same command with `--base https://shellmail.ai --allow-send --allow-destroy` → all PASS. (Deletes the `contract-prod` address at the end.)
- [ ] C9. Real check with the owner's own v1 token: `npx shellmail@1 inbox`, `npx shellmail@1 otp -w 30` while signing up somewhere, `npx shellmail@1 send` to yourself.
- [ ] C10. Canary in `v1` mode (canary/wrangler.jsonc, `CANARY_MODE=v1`, a Full `sm_` token of an owner-run address and its `V1_ADDRESS`): one run passes, meaning a verified sender's code arrives through `GET /api/mail/otp` on shellmail.ai. Keep it running through section D.
- [ ] C11. `npx wrangler tail shellmail-v2` for 15 minutes: no `email_store_failed`, no `unhandled error`. Logs carry ids and status codes only.

## D. The rollback window (T0 to T+7 days)

Watch daily (metrics are counts by closed labels only; Sentry events carry no content):

| Signal | Where | Roll back or act when |
|---|---|---|
| Refused `sm_` tokens | metric `token_auth_failed`, `prefix = sm` | a jump after C6: migrated tokens are not found (hash format, missed rows) |
| Send outcomes | metric `v1_send` by `result` | `failed` above a few percent; `global_cap` or `owner_cap` at all (raise caps or check abuse) |
| Bounces and complaints | metric `provider_event` by `type`, `suspended` | hard bounce rate over 4% of `v1_send` `sent`, or any complaint spike |
| Webhooks | metric `v1_webhook` by `result` | `http_error` or `network_error` share rising; `redirect` > 0 means users need to update URLs |
| Unknown-address rejects | metric `email_received`, outcome `rejected_unknown_address` | above v1's normal level: addresses were missed by the migration |
| Recover | metric `v1_recover` by `result` | `reserved_email` > 0: those owners need a hand-off |
| Errors | Sentry, `wrangler tail` | any `email_store_failed`, `mail_send_failed` bursts, unhandled errors |
| Canary v1 mode | heartbeat | any missed beat |

Kill switch: if sending is abused or Resend is in trouble, `npx wrangler secret put SEND_DISABLED` with value `on` (sends get `503 sending_disabled`; owner mail still flows under its own cap). Remove it to resume.

Roll back if inbound mail fails, migrated tokens are refused, or the contract fails and cannot be fixed forward the same day.

### Rollback (lossy, spec section 13)

1. [ ] R1. Switch back (dashboard): Email Routing catch-all → v1's Worker; delete every route C0 and C6 added. v1 now runs with its data as of `FREEZE_AT` (accounts) and `CUTOVER_AT` (mail).
2. [ ] R2. Copy v2's data (read-only on v2): `npx wrangler d1 export shellmail-v2 --remote --output v2-copy.sql && sqlite3 v2-copy.sqlite < v2-copy.sql`.
3. [ ] R3. `node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> --print-fetch r2-objects > fetch.sh`; read `fetch.sh`, then `sh fetch.sh`.
4. [ ] R4. `node --experimental-strip-types --no-warnings scripts/export-back.mjs --v2 v2-copy.sqlite --since <CUTOVER_AT> --raw-dir r2-objects --mapping v1-mapping.json --out export-back.sql`. Review the report: tokens disabled ___, mail ___, sent ___, deletions ___, tokens reissued in v2 ___, v2-only owners ___ and inboxes ___ (these cannot go back). `export-back.sql.must-recover` (mode 0600) lists the addresses whose v1 token the SQL **disables**, because v2 had revoked, replaced, lowered or suspended it: without this, v1 would accept those tokens again.
5. [ ] R5. This is a write to v1 production. Before it: `npx wrangler d1 time-travel info $V1_DB`, record the bookmark ___. Then `npx wrangler d1 execute $V1_DB --remote --file export-back.sql`. Same atomicity rule as the import: every statement is idempotent, fix and re-run.
6. [ ] R6. Stop v2 serving: `npx wrangler secret put SEND_DISABLED` (`on`), and either delete the Worker's routes (done in R1) and leave it idle, or `npx wrangler delete shellmail-v2` after R2 is safely copied. Decide whether to purge v2's data (D11): `v2-copy.*` and the production D1/R2 hold every migrated user's mail since cutover.
7. [ ] R7. Tell every migrated user what was lost: tokens recovered, revoked or lowered in v2 are **disabled** in v1 (the must-recover list: recover again in v1); read and archive marks made in v2; anything created with v2 (owner keys, Sandbox tokens and inboxes). Mail each address on the must-recover list individually.

## E. After the window (T+7 days, no rollback)

- [ ] Remove v1's Resend webhook and disable v1's Worker (keep its code; it is the published v1).
- [ ] v1's database still holds every user's mail and tokens as of cutover. Delete it, or keep an encrypted export for ___ days and then delete it (decision D11).
- [ ] `v1_reserved_names` stays (D10): the names are never handed out.
- [ ] Delete the work directory: `v1-copy.*`, `v2-import*.sql*`, `v2-names.sql`, `v2-copy.*`, `r2-objects/`, `export-back.sql*`, `v1-mapping.json`.
- [ ] Publishing client packages 2.0.0 (spec section 13.5) may now go ahead; it is phase 4.
````

- [ ] **Step 2: Write the notice draft**

```markdown
# Notice to v1 users (draft)

To: **every** migrated address, at its recovery email, sent individually by the owner (no shared recipient list). Addresses whose recovery email is on a ShellMail domain cannot be mailed; the homepage carries the same text for them (D9).
Send at least 7 days before cutover. Fill in the bracketed parts. Keep it free of anything about other users.

---

**Subject:** ShellMail is moving to v2 on [DATE]: your address and token keep working

Hi,

You use ShellMail with the address [ADDRESS]. On [DATE] at [TIME] UTC, shellmail.ai moves to ShellMail v2. Here is what that means for you.

**What stays the same**
- Your address, your token (it starts with `sm_`) and the last 7 days of mail move over.
- The commands, MCP tools and API calls you use today keep working with your token, including sending, with the same daily limit ([10/50/100] a day).

**What changes**
- **Retention**: every migrated address keeps 7 days of mail, whatever its plan, as the free tier did. [If D4 says otherwise for paid plans, say so here.]
- **Search** also looks in the text of your emails (the visible text, not HTML or attachments). Archived mail is left out of the inbox list unless you ask for `archived=true`.
- **Sending** can be paused for an address after repeated hard bounces or complaints (three), to protect everyone's delivery. The server also has overall daily limits; if they are reached you get `429 send_capacity_reached` and can try later.
- **Webhooks** must be `https://` on the standard port and point at a public host. A webhook that was `http://` [or otherwise refused] is **not** carried over: set it again with an https URL. Redirects are no longer followed. You can now choose your own webhook secret (`PUT /api/webhook` with `"secret"`). [If D1 changes the signature format, describe the new header here.]
- **Token recovery**: `POST /api/recover` still mails a new token to your recovery email. The old token keeps working until the new one is first used, so a recovery request someone else makes cannot cut your agent off.
- **Errors** keep `"error"` as the human message and add `"code"` and `"next_step"`.
- New addresses can no longer be created with `POST /api/addresses` or the old `npx shellmail setup`. New setups use `npx shellmail@2 setup`, which starts every agent with a Sandbox token: it can receive verification codes and links but cannot read whole emails or send.
- Your recovery email ([RECOVERY EMAIL]) becomes the owner of your address. You can get an owner key for it at any time: it lets you see your tokens, lower a token to Sandbox, or revoke it. Ask for a code with `curl -X POST https://shellmail.ai/v2/owners -H 'Content-Type: application/json' -d '{"email":"[RECOVERY EMAIL]"}'`, then send it to `/v2/owners/verify`.
- Responses gain two fields: `sender_verified` (whether the sender's domain signed the email) and `flags`. Codes hidden in an email's invisible text are no longer offered as your code.
- A deleted address is never given to anyone again (v1 released it after 14 days).

**Why**
An agent with a token like yours can read every email and send as you. Most agents only need verification codes. v2 makes that the default for new agents; yours keeps full access because you set it up that way.

**If something goes wrong**
For 7 days after the move we can switch back to v1. That switch is lossy: mail you received in v2 is copied back, but read or archive marks made in v2 are lost, and **any token you recovered, revoked or lowered in v2 is disabled in v1**, so a token you meant to stop can never work again; recover a new one in v1. We will email you if we switch back.

Questions: reply to this email.

[NAME]
```

- [ ] **Step 3: Commit**

```bash
git add docs/cutover-runbook.md docs/notices/2026-12-v2-cutover.md
git commit -m "docs: cutover runbook with freeze, monitoring and 7-day rollback; user notice draft

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 22: Staging rehearsal (needs Aaron's approval; OWNER-RUN steps)

This task touches Cloudflare and v1's data. Do not start it without Aaron's explicit OK in the session. The agent's part is limited to running scripts on local files the owner hands over, the contract runner, and the published v1 clients against the **staging** URL. Every `wrangler` command with `--remote` below is run by the owner. Nothing touches shellmail.ai's routing or v2 production.

**Files:**
- Create: `docs/staging-report-phase2.md`

- [ ] **Step 1: Ask Aaron for approval**, naming exactly what will happen: read-only schema and count queries on v1 production (docs/migration.md, steps 1-2), one `wrangler d1 export` of v1, migration 0012 (after the index pre-check) and a redacted import applied to `shellmail-v2-staging`, a Resend-verified sender for staging's own domain (`v2test.shellmail.ai` or another, never `shellmail.ai`), `RESEND_API_KEY` and `RESEND_WEBHOOK_SECRET` set on the staging Worker (by Aaron), and a staging deploy (by Aaron).

- [ ] **Step 2: OWNER-RUN: schema and planning counts** (docs/migration.md, steps 1-2, Q1-Q16). Aaron shares the schema output and the numbers only.

- [ ] **Step 3: Fill in the mapping** from the schema: `v1-mapping.json` in the owner's work directory, never in the repository, including `held_names`, `recovery_verified` and the `disable_token` and `delete_webhook` templates. Settle the token format (docs/migration.md, "Token storage"). **Stop** if it is neither plaintext nor unsalted SHA-256 hex.

- [ ] **Step 4: OWNER-RUN: export and redacted build** (docs/migration.md, steps 3 and 5, staging form with `--redact --test-address contract-test`). Review the report together; every `skipped` reason and `notes` count needs a decision.

- [ ] **Step 5: OWNER-RUN: pre-check, apply to staging and check** (docs/migration.md, steps 5b, 6 and 7). Then apply the same file again and re-run the checks: counts must not change. Build a second export a few minutes later, apply it as the "delta", and re-run step 7.

- [ ] **Step 6: Contract against staging**

```bash
SHELLMAIL_TOKEN=<test token> node --experimental-strip-types --no-warnings scripts/v1-contract.mjs \
  --base https://shellmail-v2-staging.<account>.workers.dev --address contract-test@v2test.shellmail.ai \
  --allow-send --allow-destroy --sandbox-token-env SANDBOX_TOKEN
```

Expected: all PASS. Also send a reply with `reply_to_id` and confirm from the received headers that Resend kept the `Message-ID` and that `References` is the parent chain (follow-up in docs/follow-ups.md), and trigger one hard bounce (Resend's `bounced@resend.dev`) to see `sent_messages.status = 'bounced'` and a `provider_event` data point.

- [ ] **Step 7: The published v1 clients, black box** (runbook B5): `npx -y shellmail@1 ...`, `shellmail-mcp@1` under an MCP inspector, and `@shellmail/sdk@1` with `baseUrl`, all with `SHELLMAIL_API_URL=<staging>` and the staging test token. Record PASS, FAIL or SKIP per command. A FAIL is fixed in v2 and becomes a new case in `test/v1-contract/contract.ts`; the clients' code is never read.

- [ ] **Step 8: Optional calibration against v1 (decision D8)**: with Aaron's own v1 token, `--base https://shellmail.ai --get-only`. GET requests only, his own address only. Differences go into `docs/v1-contract.md`.

- [ ] **Step 9: Rehearse the rollback** on staging: recover and revoke a token on staging first, then run `scripts/export-back.mjs` against an export of staging with `--since` set to the import time, and apply the SQL to a **local** copy of the v1 export (never v1 production). Check that the recovered and revoked addresses are on the must-recover list and that their v1 tokens are disabled in the local copy. Record the report.

- [ ] **Step 10: Canary v1 mode on staging** (Task 20): one run passes against staging with the test address.

- [ ] **Step 11: OWNER-RUN: clean up** the staging work files (docs/cutover-runbook.md, section E list).

- [ ] **Step 12: Write `docs/staging-report-phase2.md`** with counts, timings, PASS/FAIL per case and per client command, and decisions taken. No addresses, emails, tokens, subjects or bodies. Commit:

```bash
git add docs/staging-report-phase2.md
git commit -m "docs: phase 2 staging rehearsal report

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Deferred from phase 2 (recorded so nothing is lost)

- Client packages 2.0 (`shellmail@2`, `shellmail-mcp@2`, `@shellmail/sdk@2`) and their use of `GET /v2/me`: phase 4. Publishing them waits for the end of the rollback window (runbook section E).
- Owner webhooks (`/v2/webhooks`) and retries for v1 webhooks (Queues): phase 4.
- Setup choice "reading and sending" (`intended_use: "sending"`) still returns a Sandbox token with a note; an opted-in owner creates a Full token with `POST /v2/tokens {"profile": "full"}` (decision D3).
- An operator endpoint for `full_tokens_allowed` and for unsuspending a token (SQL updates for now).
- Count-based eviction for keep inboxes at 2,000 held messages; FTS for search; cached parsed bodies; expiry of pending recover replacements: `docs/follow-ups.md`.
- Updating shellmail.ai's homepage, `llms.txt` and `openapi.json` for v2 (decision D9).

## Done when

- `npm test`, `npm run test:scripts` and `npm run typecheck` pass; `npx wrangler deploy --dry-run` is clean for production, staging and the canary.
- Every v1 endpoint in `docs/v1-contract.md` is served to Full tokens in openapi.json's shapes and refused to every other credential (Tasks 5-13, policy matrix and `test/v1-policy.test.ts`).
- The v1 contract passes in Vitest (Task 16) and against staging with send and destroy allowed, and the published v1 CLI, MCP server and SDK work against staging (Task 22).
- The migration has been rehearsed on staging from a real, redacted v1 export: pre-checks 0, applied twice with identical counts, a delta applied and re-checked, and rolled back on a local copy with the stopped tokens disabled (Task 22).
- `docs/migration.md`, `docs/cutover-runbook.md` and the notice are ready for the owner; no step in them is automated.

## Open decisions for the owner

| # | Decision | Plan default |
|---|---|---|
| D1 | v1 webhook signature format and retries (v1's docs say "HMAC-signed" only). If many webhooks are live (planning query Q11), calibrate against v1 or tell users. If the format changes anyway, add a timestamp to the signed string (`t=<unix>,v1=<hex>` over `t.body`) so receivers can refuse replays, and say so in the notice. | `X-ShellMail-Signature: <hex HMAC-SHA256 of the body>`, one attempt, https only, no redirects |
| D2 | Keep `/api/auth/verify-recovery/*` (v1's free-to-shell upgrade, in llms.txt but not openapi.json) or answer 410. | Kept, as in llms.txt |
| D3 | `intended_use: "sending"` at signup: still Sandbox plus a note, or create a Full token with an address. | Note only |
| D4 | Quota for new v2 Full tokens, whether owners may raise it, and retention for migrated paid tiers (v1 says "7 days (free tier)"). | 10/day, ceiling 10; 7 days for all |
| D5 | Who may create new Full tokens: `FULL_TOKEN_POLICY=operator` (opt-in per owner) or `age:N`. | `operator` |
| D6 | Staging uses a redacted copy (the CLI enforces it). Any reason to use real data there? | Redacted |
| D7 | Addresses whose recovery email is invalid or that v2 cannot receive for (planning Q7, Q8), and addresses whose recovery email is on a ShellMail domain (Q15: migrated, never mailed). | Invalid ones not migrated and written to; reserved-domain ones migrated and listed in the homepage notice |
| D8 | GET-only calibration of the contract against v1 with your own token. | Optional, recommended |
| D9 | Route split at cutover (runbook A3: `/api/*`, `/v2/*`, `/health`, `/internal/*` to v2, www per inventory; homepage, `llms.txt`, `openapi.json` stay on v1), and when to update them. If v1 is a custom domain, the split needs a route first. | Split; update after the window |
| D10 | v1 names (live and held): reserved forever (`v1_reserved_names`), or released after some time. | Reserved forever |
| D11 | Delete v1's database after the window, or keep an encrypted export for N days; and purge v2 after a rollback. | Delete both |
| D12 | Who sets `RESEND_WEBHOOK_SECRET`, the Resend webhook and the send caps, and which domain staging uses (needs Resend verification). | Owner; `v2test.shellmail.ai`; caps per docs/deploy.md |
| D13 | If v1 stored tokens other than plaintext or unsalted SHA-256: a new hash scheme is a design change. | Stop and decide |
| D14 | Unverified recovery emails that match an existing v2 owner (pre-check `unverified_joins`): join by hand after checking, verify in v1 first, or leave unmigrated. | Not joined; decided per address |
