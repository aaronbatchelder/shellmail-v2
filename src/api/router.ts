// src/api/router.ts
import { createApp, register } from "./app";

export const app = createApp();

register(app, "GET /health", (c) => c.json({ ok: true }));
