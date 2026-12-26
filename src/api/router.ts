// src/api/router.ts
import { createApp, register } from "./app";
import { withCodeMetrics } from "./code-metrics";
import { createInbox, deleteInbox, listEmails, listInboxes, waitForCode } from "./inboxes";
import { createToken, deleteOwnerInbox, listAudit, listOwnerInboxes, listTokens, rawEmail, revokeToken, updateSettings, updateToken } from "./owner-admin";
import { createOwner, recoverOwner, verifyOwner } from "./owners";
import { decideLink, decideNotice, sendLink, showLink, showNotice, showStart } from "./go";
import { pollSession, sendDemo, startSession } from "./start";
import { me } from "./me";
import { resendEvents } from "./provider-events";
import { deleteMail, listMail, readMail, searchMail, updateMail } from "./v1/mail";
import { getOtp } from "./v1/otp";
import { listSent, sendMail } from "./v1/send";
import { getThread, listThreads } from "./v1/threads";
import { deleteWebhook, getWebhook, putWebhook } from "./v1/webhook";
import { receiveTelemetry } from "./telemetry";

export const app = createApp();

// v1 clients read {service, status, domain} (openapi.json); ok stays for v2 monitors.
register(app, "GET /health", (c) => c.json({ ok: true, service: "shellmail", status: "ok", domain: c.env.DOMAIN }));
register(app, "POST /v2/telemetry", receiveTelemetry);
register(app, "POST /v2/start", startSession);
register(app, "POST /v2/start/poll", pollSession);
register(app, "GET /go/:code", showStart);
register(app, "POST /go/:code", sendLink);
register(app, "GET /go/link/:token", showLink);
register(app, "POST /go/link/:token", decideLink);
register(app, "GET /go/notice/:token", showNotice);
register(app, "POST /go/notice/:token", decideNotice);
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
register(app, "POST /v2/demo/send", sendDemo);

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
register(app, "POST /internal/resend/events", resendEvents);
