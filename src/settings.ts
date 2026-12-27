// src/settings.ts
import { ApiError } from "./lib/errors";
import { parseTtl } from "./lib/time";

export interface OwnerSettings {
  default_ttl: string;
  max_ttl: string;
  allow_keep: boolean;
  discard_bodies: boolean;
  audit_retention_days: number;
}

export const DEFAULT_SETTINGS: OwnerSettings = {
  default_ttl: "24h",
  max_ttl: "30d",
  allow_keep: true,
  discard_bodies: false,
  audit_retention_days: 90,
};

export function readSettings(json: string | null | undefined): OwnerSettings {
  return { ...DEFAULT_SETTINGS, ...(json ? (JSON.parse(json) as Partial<OwnerSettings>) : {}) };
}

export function mergeSettings(current: OwnerSettings, patch: Record<string, unknown>): OwnerSettings {
  const next = { ...current };
  const bad = (field: string, why: string) =>
    new ApiError(400, "invalid_setting", `${field}: ${why}`, "Fix the field and send the request again.", { field });
  for (const [k, v] of Object.entries(patch)) {
    switch (k) {
      case "default_ttl":
      case "max_ttl":
        if (typeof v !== "string" || parseTtl(v) === null) throw bad(k, "use a duration like 30m, 24h or 7d");
        next[k] = v.trim();
        break;
      case "allow_keep":
      case "discard_bodies":
        if (typeof v !== "boolean") throw bad(k, "must be true or false");
        next[k] = v;
        break;
      case "audit_retention_days":
        if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 3650) throw bad(k, "must be a whole number from 1 to 3650");
        next[k] = v;
        break;
      default:
        throw bad(k, "unknown setting");
    }
  }
  if (parseTtl(next.default_ttl)! > parseTtl(next.max_ttl)!) {
    const field = "default_ttl" in patch ? "default_ttl" : "max_ttl";
    throw bad(field, field === "default_ttl" ? "cannot be longer than max_ttl" : "cannot be shorter than default_ttl");
  }
  return next;
}
