// src/client.ts
// Which client channel a request came through, from the ShellMail-Client header ("<channel>/<version>").
// Only a known channel is kept; the version and any other text are dropped, so nothing free-form is recorded.
import { CLIENTS } from "./metrics";

export type Client = (typeof CLIENTS)[number];
export const CLIENT_HEADER = "ShellMail-Client";

const KNOWN: readonly string[] = CLIENTS.filter((c) => c !== "other" && c !== "none");
const FORMAT = /^([a-z][a-z-]{0,30})\/[0-9A-Za-z.+-]{1,32}$/;

export function clientOf(header: string | undefined): Client {
  const value = header?.trim() ?? "";
  if (!value) return "none";
  const channel = FORMAT.exec(value)?.[1];
  return channel !== undefined && KNOWN.includes(channel) ? (channel as Client) : "other";
}
