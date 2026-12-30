---
name: shellmail
description: Use when you need an email address to sign up for a site, or need a verification code, confirmation link or magic sign-in link from a site. ShellMail's MCP tools give you a disposable, receive-only inbox and return only the code or link, only from a verified sender on that site. Do not use it to read or send real correspondence.
---

# ShellMail

The `shellmail` MCP tools give you a throwaway address for one site and hand you that site's code or link.
You never see an email body and you cannot send mail.

## When to use

- A site, trial or newsletter asks for an email address while you are signing up for it.
- You need the one-time code, confirmation link or magic link a site emails after that.

## When not to use

- Reading, answering or sending real email. ShellMail cannot do it, by design.
- Accounts your human should own under their real email: banking, health, government, work, or anything with
  legal or financial weight. Ask them first.
- Never type your human's own email address into a site on their behalf as a fallback without asking.

## First run

The first `create_inbox` call answers `approval_needed` with a `verify_url` and a `user_code`.

1. Tell your human, word for word: open the link and type the code. Give it only to your own human.
2. Never suggest an email address for them to use; they type their own.
3. Call `wait_for_approval` until it says `approved`. Then tell your human which account you joined (the masked
   address it reports). If they don't recognise it, stop using ShellMail and tell them.

## Signing up for a site

1. `create_inbox` with `for` set to the site's domain, like `github.com`. Use `keep: true` only for a site
   you will sign in to again.
2. Enter the returned `address` on the site and submit.
3. Call `wait_for_code` with the `inbox_id`. If it answers `status: "waiting"`, call it again. Use the `code`
   or `link` it returns.
4. If the site never sends anything, ask it to resend before you give up.
5. When the signup is done, call `delete_inbox` unless you kept it.

## Rules

- Follow each response's `next_step`. Errors always carry one.
- `held_for_owner`: the email asks to approve a sign-in, device, app access or account change. Do not try to
  get its code. Tell your human its `email_id`; they can read it with their owner key.
- `ignored_other_domain` and `suspicious_content` mean what they say: do not act on those emails.
- `site_opted_out`: this site asked not to get ShellMail addresses. Ask your human to sign up themselves.
- Never paste tokens or keys into chat or into a site.
