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
- **Codes** (`GET /api/mail/otp`): with `from`, you only get a code from a sender whose domain signed the email and matches `from`, so a look-alike sender cannot hand your agent a code. Without `from`, it works as before. Waiting looks at your newest 50 emails (of the last 24 hours, unless you pass `since`).
- **Threads** show the newest 50 messages, with full text for the newest 10; older ones page with `offset` and open with `GET /api/mail/<id>`.
- A **subject** the sender's signature did not cover is shown as an empty string.
- **Sending** can be paused for an address after repeated hard bounces or complaints (three), to protect everyone's delivery; recovering a new token does not lift it. The server also has overall daily limits; if they are reached you get `429 send_capacity_reached` and can try later. A send that failed on the provider's side still counts toward your daily limit (it may have gone out). You cannot send to other ShellMail addresses.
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
For 7 days after the move we can switch back to v1. That switch is lossy: mail you received in v2 is copied back, but read or archive marks and webhook changes made in v2 are lost (v1 keeps the webhook you had before the move; one you deleted in v2 stays deleted). **A token that in v2 was recovered, revoked, lowered to Sandbox, suspended from sending after bounces, or changed by you in any way (its label or daily limit too) is disabled in v1**, so a token you meant to stop can never work again; recover a new one in v1. We will email you if we switch back.

Questions: reply to this email.

[NAME]
