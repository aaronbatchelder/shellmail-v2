// scripts/v1-contract.mjs
// Runs the v1 contract (test/v1-contract/contract.ts) over HTTP against a deployed server.
//
//   SHELLMAIL_TOKEN=sm_... node --experimental-strip-types --no-warnings scripts/v1-contract.mjs \
//     --base https://shellmail-v2-staging.<account>.workers.dev --address contract-test@v2test.shellmail.ai \
//     [--allow-send --send-to you@example.com] [--receive-manual] [--allow-destroy] \
//     [--sandbox-token-env SANDBOX_TOKEN] [--get-only]
//
// The token is read from the environment, never from the command line, and never printed. By default only
// cases that change nothing outside the test address run. --allow-send with --send-to lets it send one email
// to that address (outside the server: v2 refuses mail to its own domains, so the address cannot mail itself;
// uses quota). --receive-manual runs the cases that need mail in the test address: it prints a subject and
// waits up to 5 minutes for you to send an email with that subject to the address from any outside mailbox
// (needs Email Routing for the address). --allow-destroy deletes the test address at the end.
// --get-only sends GET requests only (for reading a server you must not change); cases that need more are skipped.
import { parseArgs } from "node:util";
import { CASES } from "../test/v1-contract/contract.ts";

const { values: a } = parseArgs({
  options: {
    base: { type: "string" }, address: { type: "string" },
    "allow-send": { type: "boolean", default: false }, "send-to": { type: "string" },
    "receive-manual": { type: "boolean", default: false }, "allow-destroy": { type: "boolean", default: false },
    "get-only": { type: "boolean", default: false }, "sandbox-token-env": { type: "string" },
  },
});
const token = process.env.SHELLMAIL_TOKEN;
if (!a.base || !a.address || !token) throw new Error("--base, --address and SHELLMAIL_TOKEN are required");
const base = new URL(a.base);
// http only for a local `wrangler dev`.
if (base.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(base.hostname)) throw new Error("--base must be https");
if (a["allow-send"] && !a["send-to"]?.includes("@")) throw new Error("--allow-send needs --send-to <an address outside the server under test>");

class Skip extends Error {}
const api = {
  address: a.address,
  sendTo: a["send-to"] ?? "",
  token,
  sandboxToken: a["sandbox-token-env"] ? process.env[a["sandbox-token-env"]] : undefined,
  async call(method, path, body, t) {
    if (a["get-only"] && method !== "GET") throw new Skip(`${method} not allowed with --get-only`);
    const headers = { "User-Agent": "shellmail-v1-contract" };
    const bearer = t === null ? null : (t ?? token);
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(new URL(path, base), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  },
  // Someone sends the email from outside (v2 refuses mail to its own domains); this waits for it to arrive.
  async receive({ subject, text }) {
    console.log(`SEND NOW: from any outside mailbox to ${a.address}, subject "${subject}", body "${text}" (waiting up to 5 minutes)`);
    for (let i = 0; i < 150; i++) {
      const list = await api.call("GET", "/api/mail?limit=100");
      if (list.json?.emails?.some((e) => e.subject === subject)) return;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error("the email did not arrive within 5 minutes");
  },
};

const allowed = { receive: a["receive-manual"], send: a["allow-send"], destroy: a["allow-destroy"] };
const flag = { receive: "--receive-manual", send: "--allow-send --send-to", destroy: "--allow-destroy" };
let failed = 0;
for (const c of CASES) {
  if (c.needs && !allowed[c.needs]) { console.log(`SKIP ${c.id} (needs ${flag[c.needs]})`); continue; }
  try {
    await c.run(api);
    console.log(`PASS ${c.id}`);
  } catch (e) {
    if (e instanceof Skip) { console.log(`SKIP ${c.id} (${e.message})`); continue; }
    failed++;
    // The message names fields and statuses; it never includes the token.
    console.log(`FAIL ${c.id}: ${String(e.message).replaceAll(token, "<token>")}\n     source: ${c.source}`);
  }
}
console.log(failed ? `${failed} case(s) failed` : "all cases passed");
process.exitCode = failed ? 1 : 0;
