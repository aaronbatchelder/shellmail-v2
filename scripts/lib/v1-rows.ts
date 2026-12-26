// scripts/lib/v1-rows.ts
// The rows the migration reads from a copy of v1's database. v1's own tables are not known to this code: the
// operator writes one SELECT per kind (scripts/v1-mapping.example.json) that returns these columns, after
// reading v1's schema (docs/migration.md, step 1). Only the column names here are fixed.
export interface V1Address {
  address: string; // local@domain, as v1 stored it
  token: string; // as v1 stored it: see Mapping.token_format
  recovery_email: string;
  plan: string | null; // 'free', 'shell' or 'reef'
  created_at: string | number | null;
  recovery_verified?: number | null; // 1 if v1 recorded a verified recovery email
  synthetic?: boolean; // the CLI's --test-address: invented, so kept as is even under --redact
}

export interface V1Mail {
  id: string;
  address: string;
  from_addr: string | null;
  from_name: string | null;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  received_at: string | number | null;
  is_read: number | null;
  is_archived: number | null;
  otp_code: string | null;
  otp_link: string | null;
  message_id: string | null;
  in_reply_to: string | null;
}

export interface V1Sent {
  id: string;
  address: string;
  to_addr: string;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  sent_at: string | number | null;
  message_id: string | null;
}

export interface V1Webhook {
  address: string;
  url: string;
  secret: string | null;
}

// A local part v1 still holds for its old owner (v1 held a deleted address's name 14 days).
export interface V1HeldName {
  local: string;
}

export interface Mapping {
  // How v1 kept tokens: the token itself, or the hex SHA-256 of it. Anything else stops the migration
  // (docs/migration.md, "Token storage").
  token_format: "plaintext" | "sha256_hex";
  queries: { addresses: string; mail?: string; sent?: string; webhooks?: string; held_names?: string };
  // Statements for the rollback export (scripts/export-back.mjs), with :named parameters. disable_token stops
  // a v1 token v2 had revoked, replaced or lowered, so a rollback cannot revive it (:address).
  export_back?: { mail_insert: string; sent_insert?: string; delete_mail?: string; delete_address?: string; disable_token?: string; delete_webhook?: string };
}

export function checkMapping(m: unknown): Mapping {
  const x = m as Mapping;
  if (!x || (x.token_format !== "plaintext" && x.token_format !== "sha256_hex")) throw new Error("mapping.token_format must be plaintext or sha256_hex");
  if (typeof x.queries?.addresses !== "string") throw new Error("mapping.queries.addresses is required");
  for (const [k, q] of Object.entries(x.queries)) {
    if (!/^\s*select\b/i.test(q) || /;\s*\S/.test(q)) throw new Error(`mapping.queries.${k} must be a single SELECT`);
  }
  return x;
}
