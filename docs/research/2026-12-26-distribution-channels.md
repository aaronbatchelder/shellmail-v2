# ShellMail distribution-channel plan

Research date: 2026-12-26. Sources have URLs and dates (publication date where known, otherwise "accessed 2026-12-26"). Numbers from third-party roundups are marked as unverified.

## 0. The short version

- **ClawHub is still your best channel, but you are competing in the wrong aisle.** On ClawHub, AgentMail has two listings: a skill at about 38.4k and an official plugin at about 20.2k. The plugin includes an email channel. ShellMail has one skill at about 2.4k, with 0 on the second counter. It was last updated about 4 months ago, it sits in the "Development" category, and its description ("a full email client for AI agents") says nothing about v2. The quickest gain is to refresh the listing and ship a plugin.
- **The playground plus `wait_for_code` is the wedge.** It also fixes activation. The demand comes from agents that sign up for websites. AgentMail already owns the Browser Use template and gives every Browser Use Cloud session an inbox with no config. Get ShellMail into Stagehand, Playwright MCP and the open-source Browser Use recipes before those slots fill.
- **A hosted remote MCP endpoint unlocks the native directories.** The Claude connector directory needs an `https://` MCP URL; local servers can only ship inside a plugin. ChatGPT's directory also takes remote servers. The official MCP Registry feeds GitHub, VS Code and the other aggregators.
- **The real problem is install → active, so every channel should open on the playground.** The first tool call should return a working inbox with no signup and no key.

---

## 1. Research findings

### 1.1 ClawHub / OpenClaw

**How discovery works**
- ClawHub is "the public registry for OpenClaw skills and plugins." Users search with `openclaw skills search`, `openclaw plugins search` and `clawhub search`. ([OpenClaw docs: ClawHub](https://docs.openclaw.ai/tools/clawhub), accessed 2026-12-26)
- Each listing record carries "download, install, and star signals" plus security scan and moderation status. The docs do not publish a ranking formula. ([How ClawHub works](https://docs.openclaw.ai/clawhub/how-it-works), accessed 2026-12-26)
- An older version of the docs says the registry "tracks usage signals (stars, downloads) to improve ranking and visibility." ([openclawlab mirror](https://openclawlab.com/en/docs/tools/clawhub/), accessed 2026-12-26)
- Browsing is driven by **categories** and **topics**:
  - A skill can have at most 3 categories, chosen from a fixed list. A skill published without one is stored as `other`.
  - A skill can have up to 5 free-form topics of 48 characters each. The words "verified", "official", "certified", "trusted" and "clawhub" are reserved.
  - Pending releases stay out of search until the security scans pass.
  - Source: [ClawHub publishing](https://docs.openclaw.ai/clawhub/publishing), accessed 2026-12-26.
- The skills page filters by category (Integrations, Automation, Research, **Communication**, and others). There is no visible sort control. ([clawhub.ai/skills?topic=email](https://clawhub.ai/skills?topic=email), accessed 2026-12-26)
- The homepage has a curated **"Featured Plugins"** row, and it can show an official publisher's profile mark. The docs describe no equivalent for skills. ([ClawHub publishing](https://docs.openclaw.ai/clawhub/publishing))

**Skills vs plugins: two separate surfaces**
- Skills are "versioned text bundles with `SKILL.md`." Code plugins are "OpenClaw plugin packages with compatibility metadata," installed with `openclaw plugins install clawhub:<package>`. Plugins need `openclaw.compat.pluginApi` and `openclaw.build.openclawVersion` in `package.json`. ([OpenClaw docs](https://docs.openclaw.ai/tools/clawhub))
- Plugins can add runtime features that skills cannot, including **channels** (inbound messages that trigger agent turns). Plugins can also show up to 3 `recommendedPrompts` of 128 characters each on the listing page. Each release declares one category. ([ClawHub publishing](https://docs.openclaw.ai/clawhub/publishing))

**The email market on ClawHub (counts unlabeled, accessed 2026-12-26)**
- **Skills tagged #email** ([source](https://clawhub.ai/skills?topic=email)):
  - ClawCall: 97.2k
  - Himalaya: 53.9k
  - **AgentMail: 38.4k** (66 on the second counter)
  - Copywriting: 26.7k
- **Plugins tagged #email** ([source](https://clawhub.ai/plugins?topic=email)):
  - **AgentMail (official): 20.2k**
  - Gmail: 10.1k
  - Email: 6.7k
  - Small agent-inbox entrants, all under 400: OpenMail (303), AgentMailer (103), Postfleet (81), Pidgeon (69), Groundmail (65, "no account needed"), and others.
- **ShellMail's skill** ([source](https://clawhub.ai/skills?q=shellmail)):
  - Counts: 2.4k and 0
  - Category: Development
  - Topic: #email only
  - Last updated: "Updated 4mo ago"
  - Description: "full email client… Read inbox, extract…"

**What AgentMail did on ClawHub** ([AgentMail blog, 2026-08-18](https://www.agentmail.to/blog/agentmail-official-openclaw-plugin); [AgentMail OpenClaw docs](https://docs.agentmail.to/integrations/openclaw))
- It shipped an official plugin that bundles a CLI-backed skill with an **email channel**: inbound mail triggers an agent turn and the agent replies in the same thread.
- Its security pitch is "default-deny." The sender allowlist starts empty, replies stay bound to the triggering message, and the post says the intended failure mode is "nothing happens."
- The post notes ClawHub had 25 channel plugins and none of them did email. AgentMail took that empty slot.
- Implication: "safe by default" is no longer unique to ShellMail on ClawHub. ShellMail's sharper claims are:
  - verified-sender-only codes
  - an inbox with no signup
  - self-hosting

**What top skills have in common**
- Third-party roundups ([DataCamp](https://www.datacamp.com/blog/best-clawhub-skills); [Firecrawl](https://www.firecrawl.dev/blog/openclaw-skills)) and the listings above point to:
  - single-purpose names
  - a description that says when to use the skill
  - accurate categories
  - a passing security scan
- The ClawHub docs say accurate SKILL.md metadata "helps automated scans catch mismatches between declared and observed behavior." A mismatch can get a release held and hidden from search. ([How it works](https://docs.openclaw.ai/clawhub/how-it-works))
- I found **no** published ratings or review system beyond stars.

### 1.2 MCP distribution

**The official MCP Registry** ([modelcontextprotocol.io/registry/about](https://modelcontextprotocol.io/registry/about.md), accessed 2026-12-26)
- Status: "currently in preview."
- It is metadata only and stored as `server.json`. It supports npm packages **and remote URLs**, and namespaces are verified through GitHub or DNS.
- It is "intended to be consumed primarily by downstream aggregators," which pull roughly hourly. Its backers include Anthropic, GitHub, PulseMCP and Microsoft.
- For npm, `package.json` needs an `mcpName` field matching the name in `server.json`. You publish with `mcp-publisher`. ([Composio guide](https://composio.dev/blog/how-to-publish-mcp-server); [StackOne](https://www.stackone.com/blog/mcp-registry-how-to-get-listed/))
- One source counts about 23,700 servers as of 2026-08-20 (unverified).

**GitHub MCP Registry and VS Code**
- VS Code browses servers with `@mcp` in the Extensions view, and the GitHub MCP Registry has a one-click "Install in VS Code." ([VS Code docs](https://code.visualstudio.com/docs/copilot/customization/mcp-servers); [GitHub blog](https://github.blog/ai-and-ml/generative-ai/how-to-find-install-and-manage-mcp-servers-with-the-github-mcp-registry/))
- GitHub's blog says to publish through the official registry, then email partnerships@github.com to be included in the curated set. I could not verify this from an official requirements page.

**Claude: connector directory and plugin directory**
- **Connectors** need a remote HTTPS MCP server, submitted at claude.ai/directory/manage. "Local servers can't be submitted on their own and should go in a plugin instead." ([Claude submission docs](https://claude.com/docs/connectors/building/submission))
- Connector review criteria ([checklist](https://claude.com/docs/connectors/building/review-criteria.md), accessed 2026-12-26):
  - every tool needs a `title` plus `readOnlyHint` or `destructiveHint`
  - separate read and write tools
  - tool names of 64 characters or fewer
  - no prompt-injection-style descriptions
  - actionable errors and public docs
- Connectors are auto-approved as "Community," and highly useful ones get escalated to "Verified."
- **Plugins** are submitted from a GitHub repo at the same portal. One listing appears in claude.ai chat, Cowork and Claude Code, and live plugins get a **Usage tab (installs, runs, error rates)**. ([Submit your plugin](https://claude.com/docs/plugins/submit), accessed 2026-12-26)
- Anthropic recommends submitting the plugin **and** the remote MCP server as a connector.
- The Claude Code marketplace `claude-plugins-official` is added automatically, and author submissions go to `claude-community`. ([Discover plugins](https://code.claude.com/docs/en/discover-plugins))
- The Claude plugin directory already lists an email-QA plugin, "Proxy Mail QA." ([claude.com/plugins/proxy-mail-qa](https://claude.com/plugins/proxy-mail-qa))

**Cursor**
- The docs point to cursor.com/marketplace/publish. Cursor staff (Oct–Nov 2026) now prefer submissions to **cursor.directory**: go to cursor.directory/plugins/new and paste a GitHub URL. ([Cursor docs](https://cursor.com/docs/plugins); [cursor/community-plugins](https://github.com/cursor/community-plugins); [forum thread](https://forum.cursor.com/t/plugin-marketplace/160943.md))
- Marketplace review queues of 6+ weeks have been reported.

**ChatGPT / Codex**
- The app directory opened 2025-12-17. The Apps SDK is built on MCP. ([OpenAI, 2025-12-17](https://openai.com/index/developers-can-now-submit-apps-to-chatgpt/))
- A newer OpenAI page describes a plugin directory for ChatGPT and Codex where remote MCP needs "a stable, public HTTPS endpoint." ([OpenAI help](https://help.openai.com/en/articles/12515353-building-and-sharing-plugins))

**Docker MCP Catalog**
- You submit by pull request to github.com/docker/mcp-registry. Approved servers appear on hub.docker.com/mcp and in Docker Desktop within 24 hours. ([Docker blog](https://www.docker.com/blog/docker-mcp-catalog-secure-way-to-discover-and-run-mcp-servers/); [Docker docs](https://docs.docker.com/ai/mcp-catalog-and-toolkit/catalog/))
- This is a natural fit for a self-hostable product.

**Third-party directories**
- **Glama** scrapes GitHub automatically, builds your server in a container and grades License, Quality and Maintenance from A to F. You claim the listing to manage it. ([dev.to, 2026-06-23](https://dev.to/kfuras/glama-clones-your-repo-smithery-proxies-your-http-mcpso-wants-a-markdown-line-18f5))
- **mcp.so** lists a server through a one-line README pull request and verifies nothing (same source).
- **PulseMCP** has had reports of paused submissions ([rework roundup](https://resources.rework.com/tools/ai-data-infra/best-mcp-registries-and-directories-2026)).
- **Smithery** was acquired by Arcade.dev on 2026-08-05. Its proxy and managed identity **shut down on 2026-10-31**, and the directory remains. ([smithery.ai/future](https://smithery.ai/future); [Arcade blog](https://arcade.dev/blog/smithery-joins-arcade)) Treat Smithery as a low priority.
- **No source measures installs per directory.** The consensus is to publish to the official registry first, because the marketplaces increasingly sync from it ([Apideck](https://www.apideck.com/blog/mcp-server-directories); [Descope](https://descope.com/blog/post/mcp-directories)).

**Remote vs local stdio**
- There is no authoritative data on which converts better.
- A secondhand survey puts stdio at 62% of public servers, Streamable HTTP at 31% and SSE at 7% (unverified, [dev.to](https://dev.to/nishilbhave/mcp-servers-in-2026-complete-model-context-protocol-guide-52le)). Vendor guidance says remote is now the default for anything that can be remote ([Railway](https://docs.railway.com/guides/local-vs-remote-mcp-servers); [Parallel, 2026-11-22](https://parallel.ai/articles/remote-vs-local-mcp-servers)).
- My inference: for activation, remote wins.
  - There is no Node or npx requirement, and the URL can be pasted into Claude, ChatGPT and Cursor.
  - OAuth or no auth works.
  - It is required for the Claude and ChatGPT directories.
  - AgentMail runs a hosted MCP at `mcp.agentmail.to/mcp` ([AgentMail llms.txt](https://www.agentmail.to/llms.txt)).
- Keep stdio for self-hosters and for the Docker catalog.

### 1.3 Agent frameworks and marketplaces

- **Browser agents (the strongest fit for `wait_for_code`)**
  - Browser Use ships `uvx browser-use init --template agentmail` ([template](https://browser-use.com/templates/agentmail)).
  - Its open-source authentication docs show AgentMail, with a full example at `examples/integrations/agentmail/` ([Browser Use docs](https://docs.browser-use.com/open-source/customize/browser/authentication.md)).
  - Since 2026-06-10, **every Browser Use Cloud session gets an AgentMail inbox automatically, "zero config, no API key"** ([AgentMail blog, 2026-06-10](https://www.agentmail.to/blog/how-browser-use-gives-every-browser-agent-its-own-inbox)).
  - Stagehand and Browserbase have **no** built-in email/OTP tool; Browserbase documents only 1Password ([Browserbase docs](https://docs.browserbase.com/integrations/1password/quickstart.md)).
  - Playwright MCP has no email tool. Many small temp-mail MCPs fill the gap (OpenInbox, GoneBox, zerodrop, gecici.email, Fake Email). Most of them are disposable-domain services, which sites often block ([search results, accessed 2026-12-26](https://glama.ai/mcp/servers/dtcipih2mr)).
- **Claude Code / Cursor / Codex skills via skills.sh**
  - skills.sh is Vercel's directory and leaderboard, ranked by anonymous CLI install telemetry. It has 45k+ skills, and Vercel has had to deal with attempts to inflate install counts. ([Vercel blog](https://vercel.com/blog/introducing-skills); [skills.sh docs](https://www.skills.sh/docs))
  - AgentMail distributes this way: `npx skills add agentmail-to/agentmail-skills` ([AgentMail integrations](https://docs.agentmail.to/integrations/overview)).
- **LangChain**
  - New integrations must ship as standalone `langchain-<provider>` packages.
  - You then file an "Integration listing" issue. Under 50k monthly downloads you get an external listing (a table row plus a provider card); hosted guides are for packages with 50k+ downloads or featured ones. ([LangChain contributing](https://docs.langchain.com/oss/python/contributing/integrations-langchain))
  - AgentMail has `langchain-agentmail` on PyPI, plus a provider page and a tool page ([LangChain docs](https://docs.langchain.com/oss/python/integrations/tools/agentmail)).
- **Vercel AI SDK**
  - Tools ship as npm packages from a template repo, and the Tools Registry lists them by pull request ([ai-sdk.dev tools registry](https://ai-sdk.dev/tools-registry)).
  - This matches the existing TypeScript `@shellmail/sdk`.
- **CrewAI / Mastra**
  - AgentMail lists both under Frameworks ([overview](https://docs.agentmail.to/integrations/overview)). Composio gives AgentMail more coverage across LangChain, CrewAI, OpenAI Agents SDK and OpenClaw ([Composio toolkit](https://composio.dev/toolkits/agent_mail)).
- **n8n**
  - Verified community nodes go through creators.n8n.io. From 2026-05-01 they must be published from GitHub Actions with provenance, and they may not have run-time dependencies. Reviews can take 6+ weeks. ([n8n docs](https://docs.n8n.io/connect/create-nodes/deploy-your-node/submit-community-nodes))
  - This is a weak fit for verification codes, so defer it.

### 1.4 What AgentMail and others do for distribution

AgentMail raised a $6M seed round in March 2026 ([TechCrunch, 2026-03-10](https://techcrunch.com/2026/03/10/agentmail-raises-6m-to-build-an-email-service-for-ai-agents/)). Its playbook, from [llms.txt](https://www.agentmail.to/llms.txt) (accessed 2026-12-26):

1. **A setup page for each host tool:** Claude Code, Codex, Cursor, Devin, Lovable, Replit, Vercel, OpenClaw, Hermes, Grok, Meta Muse, and others.
2. **Plugins everywhere:** one open-source plugin repo for Cursor, Codex and Claude Code, a Cursor marketplace listing, a Grok plugin, and the official ClawHub plugin. The plugins use OAuth so no API key is needed ([overview](https://docs.agentmail.to/integrations/overview)).
3. **Partner embeds:** Browser Use Cloud (an inbox per session), plus Telnyx, Clay, Vercel marketplace, Stripe marketplace, and LangChain integrations announced in their newsletter.
4. **Agent self-signup:** an agent can create its own account and inbox with no human. Without a human email the inbox is receive-only, and the human claims it later with a 6-digit code ([agent onboarding docs](https://docs.agentmail.to/agent-onboarding)). This is the same pattern as ShellMail's playground. AgentMail shipped it first, so ShellMail has to compete on safety and on not needing a signup at all.
5. **Content at scale:**
   - 28 use-case pages
   - comparison pages against Resend, Gmail API, Nylas, SES, Cloudflare Email Service, and others
   - "Email MCP servers compared" and "Best Email API for OpenClaw (2026)"
   - a 40-issue newsletter
   - an evals page
   - `.md` versions of pages, plus llms.txt, auth.md and pricing.md
   - a post on 2FA/OTP signups ([2026-09-30](https://www.agentmail.to/blog/when-your-ai-agent-hits-2fa-or-an-email-otp))
6. **"Copy for Claude/Cursor" quickstarts**, so the agent can set itself up.

Other players:
- Lumbox (`waitForOtp`, [dev.to](https://dev.to/kumard3/give-your-browser-use-agent-an-email-inbox-with-lumbox-33hh))
- Nylas agent accounts ([OTP cookbook](https://developer.nylas.com/docs/cookbook/agent-accounts/extract-otp-code.md))
- OpenAgentEmail, an open-source, self-hosted AgentMail alternative with an MCP server and OTP extraction. It is early, at about 13 GitHub stars. ([Enterprise DNA listing](https://enterprisedna.co/directories/mcp/openagentemail-openagentemail))
- Hosted mailbox offers from Hostinger, Atomic Mail, OpenMail and Zoho Agent Inbox ([eesel roundup](https://www.eesel.ai/blog/agentmail-alternatives); [Zoho](https://www.zoho.com/agentinbox/))

### 1.5 Activation patterns

- **Most people who connect never make a tool call.** One MCP vendor reports that among users who reached the connect screen, "fewer than half ever produced a single tool call." Many connected but had nothing to ask, or couldn't tell whether it worked. ([dev.to, 2026-06-01](https://dev.to/remoet/nobody-installs-your-mcp-server-the-ones-who-do-dont-use-it-18ka)) Fixes from that post and its comments:
  - a setup page with a tab for each client
  - a pre-minted key, or OAuth
  - a confirmed first tool call ("it worked: `create_inbox` fired")
  - "use this when" tool descriptions
  - a starter prompt that branches on empty state
  - a one-line entry the user saves in their agent's rules file
  - about 15 tools or fewer
  - native directory distribution
- **Provision first, claim later.**
  - Neon lets an agent create a Postgres project with no signup. The project expires after 72 hours unless a human claims it. ([Neon blog](https://neon.com/blog/an-agent-provisions-a-neon-backend-a-human-claims-it-later); [Neon claimable](https://neon.com/claimable))
  - Netlify DB uses the same flow.
  - AgentMail's receive-only self-signup is the same idea for email.
- **A guided first run:** Zapier's MCP aims for a first tool call in under 10 minutes, using an onboarding skill ([Zapier docs](https://docs.zapier.com/mcp/get-started/your-first-mcp-workflow.md)). Some servers make a `get_status` call that returns a tip on first connect ([search results](https://phasetransitionsai.substack.com/p/building-mcp-servers-patterns-and)).

---

## 2. Ranked channel plan (top 8)

| # | Channel | Why now | Effort | Metric to watch |
|---|---|---|---|---|
| 1 | **ClawHub: refresh the skill and ship a plugin** | Biggest channel, +27% a month. AgentMail has 38.4k on its skill and 20.2k on its plugin; ShellMail's listing is 4 months stale and under "Development" | Skill refresh: S (1 day). Plugin: M (1–2 weeks) | Weekly ClawHub downloads and stars; share of new installs whose first call is `playground_inbox` |
| 2 | **Zero-signup playground as the default first run (applies to every channel)** | Only about 13 of thousands of installs are active, so activation is the bottleneck | M | Install → first tool call → first message received → first code returned → active at day 7 |
| 3 | **Hosted remote MCP + official MCP Registry** (feeds GitHub, VS Code and the aggregators) | Required for the Claude and ChatGPT directories. One `server.json` reaches many aggregators | M (the remote endpoint); S (registry) | Remote MCP sessions per week; installs credited to `@mcp` / GitHub |
| 4 | **Claude directory: plugin plus connector** | One listing covers claude.ai, Cowork and Claude Code, with a built-in Usage dashboard. No agent-inbox listing found yet | M | Usage tab: installs, runs, error rate |
| 5 | **Browser-agent ecosystems: Browser Use (open source), Stagehand, Playwright MCP** | `wait_for_code` fits exactly; Stagehand and Playwright have no email tool yet; AgentMail owns Browser Use Cloud | M | PRs merged; template installs; codes returned for sessions tagged as browser-agent |
| 6 | **skills.sh (`npx skills add`) plus the Cursor directory** | Cross-agent reach (Claude Code, Cursor, Codex) through one SKILL.md; AgentMail already uses it | S | skills.sh install count; cursor.directory listing views and installs |
| 7 | **SDK tool packages: Vercel AI SDK, then LangChain** | You already ship a TypeScript SDK. The AI SDK registry and LangChain's external listing are cheap, permanent backlinks | S–M | npm and PyPI downloads of the wrapper packages |
| 8 | **Self-host and trust channels: Docker MCP Catalog, Glama claim, mcp.so, comparison content** | Self-hosting is the main thing AgentMail can't match; Docker Desktop exposure; Glama grades are visible quality signals | S each | Docker pulls; Glama grade; GitHub stars; organic traffic to comparison pages |

### Channel details

#### 1. ClawHub (skill refresh plus a new plugin)

**First actions**
- Republish the skill this week with `clawhub skill publish ./skill --name "ShellMail – safe inbox & verification codes for agents"`. Then:
  - **Categories** (up to 3): Communication, Integrations, Automation. Drop "Development."
  - **Topics** (up to 5): `#email`, `#inbox`, `#verification-code`, `#otp`, `#agent-signup`.
  - **First line of SKILL.md:** "Use when you need an email address or a verification code to sign up for a site. Works instantly with no signup (playground inbox). Only returns codes from the site you're signing up for."
  - **SKILL.md sections, in order:**
    1. When to use / when NOT to use
    2. 60-second first run (the playground)
    3. Three example prompts
    4. Safety model (verified senders, receive-only playground, prompt-injection handling)
    5. Self-host
    6. Upgrade to a full inbox
  - Make sure the declared behavior matches the observed behavior, so the security scan doesn't hold the release.
- **Example prompts** (use these as the plugin's `recommendedPrompts`, 128 characters max):
  - "Get me a throwaway inbox and sign me up for the Acme newsletter, then confirm the email."
  - "Create an account on example.com and enter the verification code they email."
  - "Show me what's in my agent inbox and summarize anything from GitHub."
- Build the code plugin `@shellmail/openclaw`, published with `clawhub package publish`:
  - one `wait_for_code` tool
  - a default-deny email **channel** (inbound mail from allowlisted senders triggers a turn)
  - the bundled skill
  - `recommendedPrompts`
  - exactly one category (Communication)
- Ship a small update every 2–4 weeks with a real changelog. "Updated 4mo ago" signals that a skill is abandoned.
- Ask active users for a star: add one line to the success message after the first code is returned.

#### 2. The playground as the default first run

**First actions**
- **Make the first tool call work with no setup.** Every surface (skill, MCP, CLI, SDK) should start in playground mode when no key is present. Calling `shellmail_start` or `create_inbox` with no key returns a receive-only playground address and a claim link.
- **Copy the claim-later pattern from Neon.** Expire the playground after a set time (for example 24–72 hours). The human runs `shellmail claim` or opens a link to keep the inbox and unlock sending.
- **First success screen:**
  - "Inbox ready: x@play.shellmail…"
  - "Try: sign up for <demo site> → `wait_for_code` will return the code"
  - Host your own **demo sign-up page** that sends a code, so the first success is guaranteed in under 60 seconds.
- **Keep the tools few and clear.** Stay at about 15 tools or fewer. Write "Use this when…" descriptions and add MCP annotations (readOnlyHint, destructiveHint); both matter for Claude review.
- **Provide a rules-file line:** "When a site needs email verification, use ShellMail `wait_for_code`; never use my personal email."
- **Define "active"** as at least one code returned or message read in the last 30 days. Instrument the funnel server-side; this needs no client telemetry, which keeps the open-source crowd comfortable.

#### 3. Hosted remote MCP and the official registry

**First actions**
- Deploy `https://mcp.shellmail…/mcp` (Streamable HTTP):
  - no auth in playground mode
  - OAuth or an API key for full inboxes
- Add `mcpName` to the `shellmail-mcp` package.json.
- Write a `server.json` that lists **both** the npm package and the remote, then run `mcp-publisher login github` and `mcp-publisher publish`.
- Email GitHub partnerships for curated inclusion.
- On the docs site, add a "Connect" page with a tab for each client (Claude, ChatGPT, Cursor, VS Code, Codex, OpenClaw, Windsurf/Devin) and one-click deeplinks where they exist.

#### 4. Claude directory

**First actions**
- Submit the remote server as an **MCP connector** at claude.ai/directory/manage.
- Make a `shellmail` Claude plugin (skill plus MCP reference) in a public repo. Run `claude plugin validate`, then submit it as a **Plugin bundle**.
- Pass review:
  - split read tools (list, read, wait_for_code) from write tools (send, delete)
  - add titles and hints to every tool
  - add a public docs page
  - keep "safety" language in tool descriptions factual, not instructions to Claude
- Point to the Claude Code marketplace install command in the README.

#### 5. Browser-agent ecosystems

**First actions**
- **Browser Use:** open a pull request adding `examples/integrations/shellmail/`, a sign-up flow using `wait_for_code`, and propose a template (`uvx browser-use init --template shellmail`).
  - Pitch: the code comes only from verified senders, which is safer against a phishing email landing in the inbox, and it works self-hosted.
- **Stagehand / Browserbase:** publish a "Stagehand + ShellMail: sign up and verify in one script" example and offer it to their docs or integrations page. Browserbase currently lists only 1Password.
- **Playwright MCP:** write a recipe "Playwright MCP + ShellMail MCP" with a ready-to-paste config for both servers.
- **Content:** "Your agent's signup got stuck at 'check your email'", with a demo GIF.
- Avoid the disposable-domain problem: use real, non-blocklisted domains, or a custom domain when self-hosting, and say so on the page.

#### 6. skills.sh and the Cursor directory

**First actions**
- Put the same SKILL.md in a `shellmail/skills` repo so `npx skills add shellmail/skills` works.
- Submit it to cursor.directory/plugins/new, which auto-detects components and the MCP config.
- Add a "Copy for Claude/Cursor" setup prompt in the docs that the agent can run on itself.

#### 7. SDK and framework packages

**First actions**
- Publish `@shellmail/ai-sdk`, exporting `waitForCode`, `createInbox` and `readInbox` tools from Vercel's tool-package template, and open a pull request to the AI SDK Tools Registry.
- Then publish `langchain-shellmail` (Python, passing the standard tests) and file a LangChain "Integration listing" issue for the external listing.
- Add CrewAI and Mastra snippets in the docs. A full package isn't needed yet.

#### 8. Self-host and trust channels

**First actions**
- Open a pull request to docker/mcp-registry for the containerized self-host server. Exposure is Docker Desktop plus Hub, within 24 hours of approval.
- Claim the Glama listing and fix any License, Quality or Maintenance grade below A.
- Open a one-line pull request to mcp.so.
- Write three comparison pages:
  - "ShellMail vs AgentMail (open source, self-host, verified-sender codes)"
  - "Agent inbox vs temp mail for signups"
  - "Email MCP servers compared"
- Ship llms.txt and `.md` versions of the docs.
- Skip Smithery beyond a basic listing, since its proxy has shut down. Skip n8n and Zapier for now; they are a weak fit for verification codes and have slow review queues.

---

## 3. 30-day action list

**Week 1: fix the front door**
1. Republish the ClawHub skill with the new name, first line, categories, topics, three example prompts and the v2 section order.
2. Make playground mode the no-key default in the CLI, MCP, SDK and skill. Add the expiry and the claim link.
3. Host a demo sign-up page that sends a code, so a first code in under 60 seconds is guaranteed.
4. Add server-side funnel events: inbox_created, first_message, first_code_returned, claimed, and active at day 7. Set the baseline.
5. Rewrite tool descriptions in "Use this when…" form, add MCP annotations and split read and write tools.

**Week 2: go remote and get registered**
6. Deploy the remote Streamable HTTP MCP endpoint, with no auth for the playground and a key or OAuth for full inboxes.
7. Add `mcpName` and `server.json` (npm plus remote), then publish to the official MCP Registry. Email GitHub partnerships.
8. Build the "Connect" page with a tab for each client and deeplinks.
9. Publish the `shellmail/skills` repo (skills.sh) and submit to cursor.directory.

**Week 3: native directories and the OpenClaw plugin**
10. Submit the Claude MCP connector and the Claude plugin bundle.
11. Build and publish the `@shellmail/openclaw` code plugin: `wait_for_code`, a default-deny email channel and `recommendedPrompts`.
12. Claim Glama, open the mcp.so pull request, and open the docker/mcp-registry pull request.

**Week 4: browser agents and content**
13. Open the Browser Use pull request (examples/integrations/shellmail plus a template proposal). Publish the Stagehand and Playwright MCP recipes.
14. Publish `@shellmail/ai-sdk` and open its registry pull request. Start `langchain-shellmail`.
15. Publish the "stuck at check your email" post with a GIF, plus the ShellMail vs AgentMail comparison page. Share in the OpenClaw Discord, r/LocalLLaMA and Show HN, framed around the safety eval (0/105 leaks).
16. Review the funnel. Target: first-code rate of at least 40% of new installs, and 50+ addresses active in the last 30 days.

---

## 4. Plain-language summary (for a non-technical founder)

Most of your downloads come from ClawHub, the app store for OpenClaw agents, and it keeps growing. AgentMail, the main competitor, gets far more downloads there because it has two listings, including a "plugin" that lets agents react to new email automatically. Your listing hasn't been updated in four months and is filed under the wrong category. The first fix is cheap: refresh it this week, then build a plugin.

The bigger problem is that thousands of people install ShellMail but only about 13 actually use it. The new playground is how you fix that. Anyone, or any agent, should get a working inbox instantly, with no signup and no key, and see a verification code arrive within a minute. Every listing should lead to that moment.

Next, put ShellMail where agents already look for tools. That means a hosted version people connect by pasting a link, listed in the official MCP registry, Claude's directory, Cursor and VS Code. The best opportunity is agents that sign up for websites and get stuck at "check your email." AgentMail already has a deal with the biggest of these tools (Browser Use), but the next ones (Stagehand, Playwright) are open.

Lead with what AgentMail can't offer: it's open source, you can run it yourself, and it only hands your agent codes from the real site.

Measure one thing above everything else: how many new installs get their first verification code.
