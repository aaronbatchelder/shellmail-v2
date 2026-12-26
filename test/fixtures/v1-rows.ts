// test/fixtures/v1-rows.ts
// v1 rows as the mapping queries return them. Invented data, shaped like v1's public API.
import type { V1Address, V1Mail, V1Sent, V1Webhook } from "../../scripts/lib/v1-rows.ts";

export const NOW = "2026-12-28T12:00:00.000Z";
export const TOKENS = { alpha: "sm_alpha0000000000000000000000001", beta: "sm_beta00000000000000000000000002", gamma: "sm_gamma0000000000000000000000003" };

export const addresses: V1Address[] = [
  { address: "alpha@shellmail.ai", token: TOKENS.alpha, recovery_email: "Owner@Example.com", plan: "free", created_at: "2026-03-01T00:00:00Z" },
  // Same recovery email: one owner, two Full tokens.
  { address: "beta@shellmail.ai", token: TOKENS.beta, recovery_email: "owner@example.com", plan: "reef", created_at: 1767225600, recovery_verified: 1 },
  { address: "gamma@shellmail.ai", token: TOKENS.gamma, recovery_email: "other@example.org", plan: "shell", created_at: null },
  { address: "Bad+Tag@shellmail.ai", token: "sm_x0000000000000000", recovery_email: "x@example.com", plan: "free", created_at: null },
  { address: "nomail@shellmail.ai", token: "sm_y0000000000000000", recovery_email: "not-an-email", plan: "free", created_at: null },
  { address: "weird@shellmail.ai", token: "sm_z0000000000000000", recovery_email: "w@example.com", plan: "platinum", created_at: null },
];

const astral = "😀".repeat(25_000); // 25,000 code points, 50,000 UTF-16 units: two chunks
export const mail: V1Mail[] = [
  { id: "m1", address: "alpha@shellmail.ai", from_addr: "noreply@GitHub.com", from_name: "GitHub", subject: "Your code", body_text: "Your code is 482913", body_html: "<p>Your code is 482913</p>", received_at: "2026-12-27T10:00:00Z", is_read: 1, is_archived: 0, otp_code: "482913", otp_link: "https://github.com/verify?t=1", message_id: "<m1@github.com>", in_reply_to: null },
  { id: "m2", address: "alpha@shellmail.ai", from_addr: "friend@example.net", from_name: null, subject: "Long", body_text: astral, body_html: null, received_at: 1798452000000, is_read: 0, is_archived: 1, otp_code: null, otp_link: null, message_id: null, in_reply_to: null },
  { id: "m3", address: "alpha@shellmail.ai", from_addr: "old@example.net", from_name: null, subject: "Too old", body_text: "x", body_html: null, received_at: "2026-12-01T00:00:00Z", is_read: 0, is_archived: 0, otp_code: null, otp_link: null, message_id: null, in_reply_to: null },
  { id: "m4", address: "ghost@shellmail.ai", from_addr: "a@b.com", from_name: null, subject: "No address", body_text: "x", body_html: null, received_at: "2026-12-27T00:00:00Z", is_read: 0, is_archived: 0, otp_code: null, otp_link: null, message_id: null, in_reply_to: null },
];

export const sent: V1Sent[] = [
  { id: "s1", address: "beta@shellmail.ai", to_addr: "user@example.com", subject: "Hello", body_text: "Hi", body_html: null, sent_at: "2026-12-28T11:00:00Z", message_id: "<s1@shellmail.ai>" },
];

export const webhooks: V1Webhook[] = [
  { address: "beta@shellmail.ai", url: "https://hooks.example.com/beta", secret: "whsec_beta" },
  { address: "gamma@shellmail.ai", url: "http://insecure.example.com/x", secret: "s" },
];
