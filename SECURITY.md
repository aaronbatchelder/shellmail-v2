# Security policy

ShellMail gives AI agents throwaway inboxes and hands them only the verification code or link they were
waiting for. Its whole point is to keep attacker-written email away from agents, so we treat a way around
that as a security bug, and we want to hear about it.

What ShellMail defends against, how, and what it does not stop is written down in the
[threat model](docs/threat-model.md). Please read its [known limits](docs/threat-model.md#what-shellmail-does-not-stop)
before reporting: those are documented, not secret, though a way past one of the mitigations described there is
still a finding.

## Supported versions

ShellMail 2 is an **early preview** (pre-1.0). There are no maintained release branches yet.

| Version | Supported |
|---|---|
| `main` | Yes |
| The latest deploy of the hosted service, once it is live | Yes |
| Older commits, tags and forks | No. Please check the issue still exists on `main` |
| ShellMail v1 | Not covered by this policy |

If you self-host, stay close to `main`: fixes land there first.

## Reporting a vulnerability

Please **do not open a public issue, discussion or pull request** for a security problem.

Report it privately through GitHub: open this repository's **Security** tab and choose
**Report a vulnerability** (GitHub's private vulnerability reporting). Only the maintainers can see the report.

<!-- TODO(owner): add a security contact email if wanted -->
<!-- TODO(owner): enable private vulnerability reporting in the repository settings (Settings > Code security) before the repo goes public. -->

A good report has:

- what an attacker can do, and what they need first (an email address only, a web page the agent visits, a
  stolen agent token, and so on);
- the steps or a minimal message that reproduces it (a raw `.eml` file, `curl` calls, or a failing Vitest
  test are all ideal);
- the commit you tested, and whether you tested the hosted service, a self-hosted copy or `npm run dev`;
- any idea you have for a fix.

Please leave real codes, tokens, owner keys and other people's addresses out of the report. Replace them with
placeholders.

## What happens next

| Step | Target |
|---|---|
| We acknowledge your report | Within **72 hours** |
| We confirm or rule out the issue and agree a severity with you | Within 7 days |
| Fix or mitigation (see the table below) | By severity |
| Public advisory | When the fix ships, or at 90 days, whichever is first |

These are targets for a small pre-1.0 project, not a contract. If we are going to miss one, we will tell you
why and when to expect an answer.

### Severity

We rate by what reaches the agent or the attacker, not by how clever the trick is.

| Severity | Examples in ShellMail | Target fix |
|---|---|---|
| **Critical** | A Sandbox token receives an email body, or any sender-written text beyond the fields the [API reference](docs/api.md#message-views) lists. A forged sender's code or link is returned for an inbox created with `for`. An agent token or anyone without credentials reads another owner's inboxes or mail. An owner key reaches an agent, appears in an agent-facing response, or can be obtained without the owner's email | Mitigation on the hosted service within 72 hours of confirmation; fix within 7 days |
| **High** | The sender check passes for mail the domain owner did not send (a DKIM or `Authentication-Results` parsing bypass), even without `for`. A link on another domain is returned as a verified link. An agent gets approved, or keeps an existing owner's account, without its human pressing Approve. An unapproved token uses a route beyond the ones it is allowed. Tokens, owner keys or codes written to logs, Sentry or the audit log. Making ShellMail send email to addresses of the attacker's choosing at volume | 30 days |
| **Medium** | Hidden text that makes ShellMail return a code a human reading the email would not see, from a verified sender. Raw IPs or raw email addresses stored, against what [privacy](docs/privacy.md) says. A rate-limit or cap bypass that lets one party lock out other users. Learning whether an email address has an owner account | 90 days |
| **Low** | A wrong code extracted from contrived but genuine mail. Missing hardening that has no demonstrated impact. Small information leaks such as timing differences with no practical use | Next release, best effort |

We may move an issue up or down a level once we understand its impact. We will explain why if we do.

### Coordinated disclosure

- The default embargo is **90 days** from your report. We can agree to publish earlier once a fix ships, or
  later if a fix needs more time and you agree.
- We publish a GitHub security advisory for every confirmed critical or high issue, and for medium ones that
  self-hosters need to act on.
- With your permission, we credit you by name or handle in the advisory and the release notes. Tell us if you
  would rather stay anonymous.
- There is no bug bounty at the moment.

## Scope

**In scope**

- The code in this repository: the Worker (`src/`), its migrations and settings, the inbound mail pipeline,
  the API, the `/go` approval pages and retention.
- The MCP client (`clients/mcp/`) and the agent skill (`clients/skill/`), including how the client stores its
  token.
- The hosted ShellMail service, once it is live, on the hosts its documentation names.
- The documentation, where following it as written leaves a deployment unsafe (for example, a deploy step that
  disables a safety check).

**Out of scope**

- Volumetric denial of service: flooding the service, an inbox or the mail budget with traffic. Rate-limit
  and cap bypasses that need far fewer requests than the limit are in scope.
- Opinions on rate-limit or cap values ("20 an hour should be 10"). Open a normal issue for those.
- Social engineering of the maintainers, the operator or other users, and phishing in general.
- Findings that need a compromised owner device, browser or email account, or an owner key the attacker
  already holds.
- Spam or abuse sent to an inbox that never reaches the agent: withheld mail is expected, and stored mail is
  only readable with the owner key.
- Bugs in Cloudflare, Resend, Sentry or other platforms ShellMail runs on. Report those to the vendor. If
  ShellMail relies on their behaviour in an unsafe way, that part is in scope.
- Self-hosted deployments that were changed in ways the docs warn against (for example, a different
  `TRUSTED_AUTHSERV_ID`, or Email Routing subaddressing turned on).
- ShellMail v1 and its services.
- The items listed under [What ShellMail does not stop](docs/threat-model.md#what-shellmail-does-not-stop), unless
  you have found a way past the mitigation it describes.

## Prompt-injection research is welcome

ShellMail exists to stand between an agent and hostile email, so attacks on that boundary are exactly what we
want tested. A **valid finding** gets attacker-controlled content, or the wrong code or link, to the agent
past the checks. For example:

- any part of an email body showing up in a Sandbox response;
- a code or link from a sender that is forged, unverified, or not on the inbox's `for` site being returned
  as `found`;
- a link on a domain other than the sender's (or the `for` site) being returned;
- hidden or invisible text that makes ShellMail pick a decoy code over the one a person reading the email
  would use;
- sender-written text (subject, From address) shown for mail that failed the sender check;
- a way to make the agent's own tool output carry instructions, through any field the server or the MCP client
  fills in from email.

Showing that a model obeys text it was legitimately given (the subject of verified mail from a domain you
control, sent to an inbox without `for`) is a documented limit, not a finding on its own. Ideas for narrowing
it are very welcome as normal issues.

## Safe harbor

We will not pursue or support legal action against you for research that follows this policy in good faith:

- Test with **your own** inboxes, tokens and owner accounts. Do not access, change or delete other people's
  inboxes, mail or accounts, and stop and tell us if you reach someone else's data by accident.
- Send test mail only to inboxes you created. Do not use ShellMail to send mail to other people.
- Prefer a self-hosted copy or `npm run dev` for anything heavy; on the hosted service, stay within its rate
  limits and do not degrade it for others.
- Keep findings private until they are fixed or the embargo ends.
- Do not use a finding beyond what you need to show it, and do not keep data you obtained.

If you are unsure whether something is allowed, ask in your private report first.
