/**
 * Story 4.27: the built-in `cloudflare` provider for transactional mail. It sends through Cloudflare Email Sending's
 * Workers `send_email` binding (`env.EMAIL`), so it needs no API key and no third-party account: `PX_EMAIL_PROVIDER=cloudflare`
 * plus `PX_EMAIL_FROM` on a domain onboarded to Email Sending, and the binding in wrangler.jsonc:
 *
 *   "send_email": [{ "name": "EMAIL" }]
 *
 * The binding's structured `send({ from, to, subject, text })` resolves to `{ messageId }`. A service error is an Error
 * with a `code` (`E_SENDER_DOMAIN_NOT_AVAILABLE`, `E_RECIPIENT_PLAN_RESTRICTED`, ...); a malformed message is a TypeError
 * with no code. https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
 */
export const CLOUDFLARE_PROVIDER = "cloudflare";
/** The env name the `send_email` binding must have. */
export const EMAIL_BINDING = "EMAIL";
/** The `status()` problem when PX_EMAIL_PROVIDER=cloudflare but the Worker has no `send_email` binding named EMAIL. */
export const EMAIL_BINDING_MISSING = "EMAIL_BINDING_MISSING";

const HEADER_BREAK = /[\r\n\0]/;
const SERVICE_CODE = /^E_[A-Z0-9_]{1,48}$/;

/** The part of the `send_email` binding this provider uses. */
export interface SendEmailBinding {
  send(message: {
    from: string | { email: string; name: string };
    to: string;
    subject: string;
    text: string;
  }): Promise<{ messageId?: unknown } | undefined | null>;
}

/** The Worker's `send_email` binding, when it has one under EMAIL_BINDING. */
export function emailBindingOf(env: unknown): SendEmailBinding | undefined {
  if (!env || typeof env !== "object") return undefined;
  const binding = (env as Record<string, unknown>)[EMAIL_BINDING];
  return binding && typeof binding === "object" && typeof (binding as { send?: unknown }).send === "function" ? (binding as SendEmailBinding) : undefined;
}

/** A display name from PX_EMAIL_CONFIG's optional `fromName`; an error when it is set but unusable. */
export function cloudflareFromName(config: Record<string, unknown>): { fromName?: string } | { error: string } {
  const fromName = config.fromName;
  if (fromName === undefined) return {};
  if (typeof fromName !== "string" || fromName.trim().length === 0 || fromName.length > 128 || HEADER_BREAK.test(fromName)) {
    return { error: "config.fromName must be a string of at most 128 characters without CR, LF or NUL" };
  }
  return { fromName: fromName.trim() };
}

export type CloudflareSendResult = { status: "sent"; externalId: string } | { status: "failed"; error: string };

/**
 * Sends one mail through the binding, once (never retried: a lost answer may come after Cloudflare accepted it). Never
 * throws; the error code it returns names the binding's code, never the message text, address or body.
 */
export async function sendWithCloudflare(
  binding: SendEmailBinding,
  mail: { from: string; fromName?: string; to: string; subject: string; text: string },
): Promise<CloudflareSendResult> {
  try {
    const result = await binding.send({
      from: mail.fromName ? { email: mail.from, name: mail.fromName } : mail.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
    });
    const id = result?.messageId;
    if (typeof id === "string" && id.trim().length > 0) return { status: "sent", externalId: id.slice(0, 255) };
    return { status: "failed", error: "CLOUDFLARE_NO_MESSAGE_ID" };
  } catch (error) {
    const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
    if (typeof code === "string" && SERVICE_CODE.test(code)) return { status: "failed", error: `CLOUDFLARE_${code}` };
    if (error instanceof TypeError) return { status: "failed", error: "CLOUDFLARE_INVALID_MESSAGE" };
    return { status: "failed", error: "CLOUDFLARE_SEND_ERROR" };
  }
}
