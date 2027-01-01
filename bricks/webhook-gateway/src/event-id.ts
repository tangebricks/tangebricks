// Which event a delivery is. The id comes from what the signature covers: the field of the body that the subscription names
// (`event_id_path`), else the SHA-256 of the whole body, or of id and body when the scheme signs an id header (`{id}`).
// Headers that are not signed never give it.
import { sha256HexString } from "./crypto.ts";
import { renderSignedPayload, type WebhookSignatureScheme } from "./signature-scheme.ts";

/** A longer id is stored as its digest. */
const MAX_EVENT_ID_LENGTH = 255;

export function getHeaderCaseInsensitive(headers: Record<string, string>, headerName: string): string | undefined {
  const lower = headerName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim().length > 0) {
      return v;
    }
  }
  return undefined;
}

/** The text or number at `dotPath`. */
function extractByDotPath(obj: unknown, dotPath: string | null | undefined): string | number | null {
  if (!dotPath || !dotPath.trim()) return null;
  const cleaned = dotPath.trim().replace(/^\$\.?/, "");
  const parts = cleaned.split(".").filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (part === "__proto__" || part === "constructor" || part === "prototype") return null;
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[part];
  }
  if (typeof cur === "string" && cur.trim().length > 0) return cur.trim();
  if (typeof cur === "number" && Number.isFinite(cur)) return cur;
  return null;
}

export interface WebhookEventId {
  eventId: string;
  /** What versions before 2.0.0 stored for this delivery. Only looked up in their rows, so a repeat of an old delivery is still known. */
  earlierIds: string[];
}

export async function webhookEventId(input: {
  payload: unknown;
  rawBody: string;
  headers: Record<string, string>;
  eventIdPath: string | null;
  /** The scheme that verified the request; none with a shared secret or without a check. */
  scheme: WebhookSignatureScheme | undefined;
}): Promise<WebhookEventId> {
  const { headers, rawBody, scheme } = input;
  const found = extractByDotPath(input.payload, input.eventIdPath);
  // A number is an id only when it is whole and JSON carries it exactly: larger ones are rounded, and then two events look alike.
  const named = typeof found === "number" ? (Number.isSafeInteger(found) ? String(found) : null) : found;
  if (named !== null) {
    if (named.length <= MAX_EVENT_ID_LENGTH) return { eventId: named, earlierIds: [] };
    return { eventId: `id:${await sha256HexString(named)}`, earlierIds: [named] };
  }

  const header = (...names: string[]) => names.map((name) => getHeaderCaseInsensitive(headers, name)).find((value) => value !== undefined);
  const deliveryHeader = header("x-webhook-delivery", "x-delivery-id", "x-event-id", "x-request-id");
  const signature = scheme && header(scheme.signatureHeader, "x-signature-ed25519", "x-signature", "x-hub-signature-256");
  // The time is left out, so a retry that is signed again is the same event.
  const eventId = scheme?.signedPayload.includes("{id}")
    ? `signed:${await sha256HexString(renderSignedPayload(scheme, { rawBody, headers }, ""))}`
    : `body:${await sha256HexString(rawBody)}`;
  return {
    eventId,
    earlierIds: [
      ...(found === null ? [] : [String(found)]),
      `sig:${await sha256HexString(signature ?? rawBody)}`,
      ...(deliveryHeader ? [deliveryHeader.trim()] : []),
    ],
  };
}
