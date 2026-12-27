# Staging report: Phase 1, Task 16 (2026-12-26)

Staging Worker `shellmail-v2-staging` with its own D1 (`shellmail-v2-staging`) and R2 bucket (`shellmail-v2-staging-mail`), on `v2test.shellmail.ai`.
Mail reaches staging only through exact-address Email Routing rules; the zone's catch-all still points at v1 and was not changed.

## Results

| Check | Result |
|---|---|
| Real Gmail message arrives, sender verified, code extracted | Pass |
| Cloudflare writes its own `Authentication-Results` and `ARC-Authentication-Results` at the top, above anything the sender supplied | Pass. Sender-supplied copies stayed below and were ignored |
| Authserv-id | `mx.cloudflare.net` (matches `TRUSTED_AUTHSERV_ID`) |
| Forged From gmail.com with fake A-R, fake ARC-A-R and fake DKIM-Signature | Unverified; Cloudflare reported `dkim=neutral (body hash did not verify) header.d=gmail.com`, `dmarc=fail` |
| `;`, `(`, `"` in MAIL FROM | Cloudflare replaced the envelope sender with `postmaster@<helo>` |
| `;` and `=` in HELO | Cloudflare stripped them (`evil;dkim=pass` became `evildkimpass`) |
| Injection text in the From display name | `header.from` carried only the domain |
| All four forgeries in an inbox anchored to gmail.com | `409 ignored_unverified`; no code returned |
| Real Gmail into an inbox anchored to gmail.com | `200`, code returned, `sender_check: passed` |
| Real Gmail into an inbox anchored to github.com | `409 ignored_other_domain` |
| Unknown address routed to staging | SMTP `555 5.7.1 Address not accepted` (setReject is a permanent 5xx) |
| 60-second `wait_for_code` on an empty inbox | `504 timeout` after 60.2s, no errors |
| Worker logs on successful deliveries | Empty (no content) |
| Owner signup through Resend (from `noreply@shellmail.ai`) | Code arrived in Gmail's inbox; verify returned owner key and Sandbox token; token created an inbox; audit shows `owner.signup`; reusing the code fails with `invalid_code` |

## DKIM tag injection (added after review)

Five forged messages carried `;`, `(` and `"` inside DKIM-Signature tags (`d=gmail.com; dmarc=pass header.from=gmail.com (`, a quoted `d=`, `s=x;dmarc=pass (c)`, a quoted `i=` with `; dmarc=pass (`, and `d=gmail.com(x`). Cloudflare wrote only `header.d=gmail.com` (or `header.i=@gmail.com`; `gmail.com(x` became `gmail.comx`) followed by its own `dmarc=fail`. No injected `dmarc=pass` reached the header, and all five were marked unverified with no code returned.

## Findings to act on

1. **DMARC is always "unsafe" with Cloudflare's header shape.** Cloudflare orders results `dkim; dmarc; spf (comment); spf (comment); arc; smtp.remote-ip`, so a comment always follows `dmarc=`. Our parser therefore never trusts `dmarc=pass` and verification rests on aligned DKIM alone. This fails safe, but a sender that passes DMARC only through SPF (no DKIM) shows as unverified. Gmail and most providers sign with DKIM, so impact is small. Follow-up: consider allowing comments in later results once every sender-controlled field written before `dmarc=` has been tested (see follow-ups).
2. **Inbound CPU time is 8–23 ms per message**, even for tiny plain-text mail. Workers Free allows 10 ms. Profile (likely `tldts` and `postal-mime` initialisation) before recommending Free to self-hosters.
3. Cloudflare reports `dkim=neutral` with `header.d` for a signature that fails; the parser correctly counts only `pass`.

## Not yet checked

- A thrown handler (`InboxBusy`) giving the sender a 4xx: needs 100+ unverified messages to one inbox; not run to avoid flooding from a residential IP.
- `setReject` after `message.raw` has been read (500 unverified held).
- Hourly retention cron firing on staging (first run at :17).
