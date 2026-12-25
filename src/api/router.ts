// src/api/router.ts
import { createApp, register } from "./app";
import { createOwner, recoverOwner, verifyOwner } from "./owners";

export const app = createApp();

register(app, "GET /health", (c) => c.json({ ok: true }));
register(app, "POST /v2/owners", createOwner);
register(app, "POST /v2/owners/verify", verifyOwner);
register(app, "POST /v2/owners/recover", recoverOwner);
