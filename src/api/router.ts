// src/api/router.ts
import { createApp, register } from "./app";
import { withCodeMetrics } from "./code-metrics";
import { createInbox, deleteInbox, listEmails, listInboxes, waitForCode } from "./inboxes";
import { createToken, deleteOwnerInbox, listAudit, listOwnerInboxes, listTokens, rawEmail, revokeToken, updateSettings } from "./owner-admin";
import { createOwner, recoverOwner, verifyOwner } from "./owners";
import { decideLink, decideNotice, sendLink, showLink, showNotice, showStart } from "./go";
import { pollSession, sendDemo, startSession } from "./start";
import { receiveTelemetry } from "./telemetry";

export const app = createApp();

register(app, "GET /health", (c) => c.json({ ok: true }));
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
register(app, "DELETE /v2/tokens/:id", revokeToken);
register(app, "PUT /v2/settings", updateSettings);
register(app, "GET /v2/owner/inboxes", listOwnerInboxes);
register(app, "DELETE /v2/owner/inboxes/:id", deleteOwnerInbox);
register(app, "GET /v2/audit", listAudit);
register(app, "POST /v2/inboxes", createInbox);
register(app, "GET /v2/inboxes", listInboxes);
register(app, "DELETE /v2/inboxes/:id", deleteInbox);
register(app, "GET /v2/inboxes/:id/code", withCodeMetrics(waitForCode));
register(app, "GET /v2/inboxes/:id/emails", listEmails);
register(app, "GET /v2/emails/:id/raw", rawEmail);
register(app, "POST /v2/demo/send", sendDemo);
