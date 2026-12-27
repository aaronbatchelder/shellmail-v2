import { afterEach, expect, it, vi } from "vitest";
import { memoryOutbox } from "../src/mailer";
import { call, signup } from "./helpers";
import { callWith, captureMetrics } from "./metrics-helpers";

afterEach(() => vi.restoreAllMocks());

async function codeFor(email: string): Promise<string> {
  memoryOutbox.length = 0;
  await call("POST", "/v2/owners", { body: { email } });
  return /\b(\d{6})\b/.exec(memoryOutbox.at(-1)!.text)![1]!;
}

it("counts a signup by intended use and client, and a recovery as no signup", async () => {
  const m = captureMetrics();
  const code = await codeFor("new@example.com");
  const r = await callWith("POST", "/v2/owners/verify", {
    body: { email: "new@example.com", code, intended_use: "reading" },
    headers: { "ShellMail-Client": "cli/2.0.0" },
  });
  expect(r.status).toBe(200);
  await signup("new@example.com"); // the owner exists now: this is a recovery
  expect(m.of("owner_signup")).toEqual([["reading", "cli"]]);
  expect(m.of("owner_code_email")).toEqual([["signup", "sent"], ["recover", "sent"]]);
});

it("records unset when intended_use is missing or not one of the options", async () => {
  const m = captureMetrics();
  await signup("a@example.com");
  const code = await codeFor("b@example.com");
  await call("POST", "/v2/owners/verify", { body: { email: "b@example.com", code, intended_use: "owner@example.com" } });
  expect(m.of("owner_signup")).toEqual([["unset", "none"], ["unset", "none"]]);
});

it("counts a code email that could not be sent", async () => {
  const m = captureMetrics();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(memoryOutbox, "push").mockImplementation(() => {
    throw new Error("mail down");
  });
  const r = await call("POST", "/v2/owners", { body: { email: "x@example.com" } });
  expect(r.status).toBe(500);
  expect(m.of("owner_code_email")).toEqual([["signup", "failed"]]);
});
