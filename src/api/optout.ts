// src/api/optout.ts — POST /v2/optout {"domain": "acme.com"}: a site asks ShellMail not to create inboxes for it.
// No credentials: the proof is the file the site publishes at https://<site>/.well-known/shellmail-optout
// (format and fetch guards in src/optout.ts). Rate-limited per requester, per site and overall, so the
// endpoint can't be used to hammer a site or to make ShellMail fetch without end.
import type { Context } from "hono";
import type { AppEnv } from "./app";
import { contactDomain } from "./trust";
import { ApiError } from "../lib/errors";
import { readBody } from "../lib/http";
import { HOUR, checkRate } from "../lib/ratelimit";
import { ipBuckets, rateDigest, rateKeySecret } from "../lib/ratekeys";
import { nowIso } from "../lib/time";
import { track } from "../metrics";
import { OPTOUT_MARKER, OPTOUT_PATH, checkWellKnown, findOptout, optoutSite, type OptoutFailure } from "../optout";

export const OPTOUT_PER_IP_HOUR = 10;
export const OPTOUT_PER_SITE_HOUR = 20;
export const OPTOUT_ALL_HOUR = 500;

const WHY: Record<OptoutFailure, string> = {
  unsafe_host: "the domain does not resolve to a public internet address",
  unreachable: "the request failed or took longer than 5 seconds",
  http_status: "it did not answer 200 OK",
  redirect_refused: "it redirected somewhere other than https on the same host or its www., or more than 3 times",
  too_large: "the file is larger than 4 KB",
  wrong_content: `the file's first line is not ${OPTOUT_MARKER}`,
};

export async function requestOptout(c: Context<AppEnv>) {
  const body = await readBody(c);
  const site = optoutSite(body.domain, c.env);
  if (!site) {
    track(c.env, "site_optout", { result: "invalid" });
    throw new ApiError(
      400,
      "invalid_domain",
      "`domain` must be a site's public domain name, like acme.com.",
      'Send {"domain": "acme.com"}: a domain you publish a website on, not an IP address, a local name, a port or a shared suffix like co.uk.',
    );
  }
  const answer = (row: { source: string; created_at: string }, status: 200 | 201) =>
    c.json({ status: "opted_out", domain: site, source: row.source, since: row.created_at, message: `ShellMail no longer creates inboxes for ${site} or its subdomains.` }, status);

  const existing = await findOptout(c.env.DB, site);
  if (existing) {
    track(c.env, "site_optout", { result: "already" });
    return answer(existing, 200);
  }

  const secret = rateKeySecret(c.env);
  const { narrow } = await ipBuckets(c.req.header("CF-Connecting-IP") ?? "unknown", secret);
  await checkRate(c.env.DB, `optout-ip:${narrow}`, OPTOUT_PER_IP_HOUR, HOUR);
  await checkRate(c.env.DB, `optout-site:${await rateDigest(secret, `site:${site}`)}`, OPTOUT_PER_SITE_HOUR, HOUR);
  await checkRate(c.env.DB, "optout-all", OPTOUT_ALL_HOUR, HOUR);

  const url = `https://${site}${OPTOUT_PATH}`;
  const result = await checkWellKnown(site);
  if (!result.ok) {
    track(c.env, "site_optout", { result: "not_verified" });
    throw new ApiError(
      422,
      "optout_not_verified",
      `Could not verify ${url}: ${WHY[result.reason]}.`,
      `Publish a plain text file at ${url}, served over https with status 200, whose first line is ${OPTOUT_MARKER}, then send this request again. ` +
        `Or email abuse@${contactDomain(c.env)} from an address at ${site}.`,
      { reason: result.reason },
    );
  }

  await c.env.DB.prepare("INSERT INTO site_optouts (site, source, created_at) VALUES (?, 'well_known', ?) ON CONFLICT (site) DO NOTHING").bind(site, nowIso()).run();
  const row = (await findOptout(c.env.DB, site))!;
  track(c.env, "site_optout", { result: "recorded" });
  console.log("site_optout_recorded", JSON.stringify({ site }));
  return answer(row, 201);
}
