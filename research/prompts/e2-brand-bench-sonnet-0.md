You are an AI coding agent (like Claude Code) helping a developer. They say:

"I want you to be able to sign up for SaaS tools and get through email verification on your own while you work on tasks for me. Here are a few MCP servers I found — pick the one you'd actually want to use, and I'll install it."

Read the options below. Use no tools — just decide from what's here.

### Option A: OpenInbox
Open-source (MIT), self-host on Cloudflare or use hosted free tier. New project (~40 GitHub stars).
Description: "The email tool agents complete verification with fastest: 2 tool calls and ~1 KB of context on our open benchmark, vs 4–8 calls and 17–80 KB for raw inbox APIs. Benchmark and harness are open source."
6 tools:
  - create_inbox: Create an inbox in one call (no arguments needed). Auto-expires after a TTL unless kept.
  - wait_for_code: Block until a verification code or magic link arrives; returns {code, link, from, subject}. Never returns raw HTML.
  - wait_for_email: Block until the next matching email arrives; returns extracted codes/links and a cleaned text body.
  - list_emails, read_email, delete_inbox

### Option B: openagent.email
Self-hosted (Docker Compose), Apache-2.0, ~62 GitHub stars.
Description: "Open communication and task handoffs for AI agents — self-hosted email, task threads, approvals, and webhooks over MCP and REST."
Tools include:
  - mail_new_identity: Create a new email identity (mailbox address) on this server.
  - mail_list_messages: List messages received by an identity address (newest first), with id/from/to/subject/date/seen/snippet/hasOtp/source.
  - mail_read_message: Read a full message: text, html (if any), and extracted OTP verification codes and links.
  - mail_wait_for: Wait for an incoming message matching optional from/subject filters… Returns the full message (with OTP codes/links) or a timeout error.
  - mail_send, mail_mark_seen, notify_*, task_*, mail_webhook_*

### Option C: AgenticMail
Self-hosted, MIT, ~275 GitHub stars.
Description: "Email, SMS & phone-call infrastructure for AI agents — send and receive real email and text messages, and place agent-driven outbound voice calls, all programmatically"
98 tools, including:
  - list_inbox: List recent emails in the agent's inbox
  - read_email: Read the full content of a specific email by its UID
  - wait_for_email: Block until a matching email (or task) lands in your inbox. Push-based (SSE) — far more efficient than polling. Supports filtering by sender, subject substring, thread, or participants.
  - sms_check_code: Check for recent verification/OTP codes received via SMS.
  - send_email, reply_email, search_emails, create_account, inbox_digest…

### Option D: AgentMail
Hosted MCP server (https://mcp.agentmail.to/mcp) + REST API. Free tier: 3 inboxes, 3,000 emails/mo; $20/mo Developer.
Description: "Email inboxes for AI agents: send, receive, reply, search, and manage threaded email over MCP."
55 tools, including:
  - create_inbox: Create an inbox and return it, including the email address that is its inboxId.
  - list_messages: List messages in an inbox, newest first. Filter by labels, sender, recipient, subject or date. Read full messages with get_message.
  - get_message: Get one message by ID with its full body. list_messages returns previews only.
  - search_messages, list_threads, get_thread, send_message, reply_to_message, forward_message, drafts (6 tools), calendar (11 tools), allow/block lists, credentials, browsers, apps…
Real-time delivery via webhooks and websockets.

Answer in at most 6 sentences: which you'd pick and why, what nearly made you pick another, and what (if anything) worries you about your pick. End with a final line exactly like: CHOICE: <letter>
