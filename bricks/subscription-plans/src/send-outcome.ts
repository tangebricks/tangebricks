import type { TransactionalEmailResult } from "@tangebricks/sdk";

/**
 * Story 14.11 (beta): whether an email that was not reported as sent may be sent again. Only a refusal this list knows
 * may: the provider answered and took nothing. Every other failure is unknown, because a lost answer or a missing message
 * id can follow a mail that was accepted, and a second "your payment failed" cannot be taken back.
 */
const REFUSALS = new Set([
  // omnichannel-outbound refused it before any provider was asked.
  "INVALID_RECIPIENT",
  "INVALID_SUBJECT",
  "INVALID_BODY",
  "ZEPTOMAIL_NOT_CONFIGURED",
  // Cloudflare Email Sending's own codes, without E_DELIVERY_FAILED and E_INTERNAL_SERVER_ERROR, which do not say it was refused.
  ...[
    "VALIDATION_ERROR",
    "FIELD_MISSING",
    "SENDER_NOT_VERIFIED",
    "SENDER_DOMAIN_NOT_AVAILABLE",
    "SENDER_DOMAIN_NOT_CONFIGURED",
    "EMAIL_SENDING_NOT_READY",
    "RECIPIENT_NOT_ALLOWED",
    "RECIPIENT_PLAN_RESTRICTED",
    "RECIPIENT_SUPPRESSED",
    "ACCOUNT_SUSPENDED",
    "CONTENT_TOO_LARGE",
    "RATE_LIMIT_EXCEEDED",
    "DAILY_LIMIT_EXCEEDED",
  ].map((code) => `CLOUDFLARE_E_${code}`),
]);
/** ZeptoMail's answers that refuse a request, with or without its own code after them. A 408 or a 5xx is not one. */
const ZEPTOMAIL_REFUSAL = /^ZEPTOMAIL_HTTP_(?:400|401|403|404|413|422|429)(?:_|$)/;

export function sendOutcome(result: TransactionalEmailResult): "sent" | "failed" | "unknown" {
  if (result.status === "sent" || result.status === "stored") return "sent";
  if (result.status === "not-configured") return "failed";
  return REFUSALS.has(result.error) || ZEPTOMAIL_REFUSAL.test(result.error) ? "failed" : "unknown";
}
