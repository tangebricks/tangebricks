// Which event a delivery is. The id comes from the body, the part of a request that every signature scheme covers: the field
// the subscription names (`event_id_path`), else the SHA-256 of the whole body. Headers that are not signed never give it.
import { sha256HexString } from "./crypto.ts";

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

/** The id at `dotPath`: a text that is not empty, or a whole number that JSON carries exactly. Anything else is no id. */
function extractByDotPath(obj: unknown, dotPath: string | null | undefined): string | null {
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
  if (typeof cur === "number" && Number.isSafeInteger(cur)) return String(cur);
  return null;
}

export interface WebhookEventId {
  eventId: string;
  /** What versions before 2.0.0 stored for this delivery. Only looked up, so a repeat of an old delivery is still known. */
  earlierIds: string[];
}

export async function webhookEventId(input: {
  payload: unknown;
  rawBody: string;
  headers: Record<string, string>;
  eventIdPath: string | null;
  /** The header with the signature, or null when the header is a secret or nothing, and so the same for every event. */
  signatureHeader: string | null;
}): Promise<WebhookEventId> {
  const { headers, rawBody } = input;
  const named = extractByDotPath(input.payload, input.eventIdPath);
  if (named !== null) {
    if (named.length <= MAX_EVENT_ID_LENGTH) return { eventId: named, earlierIds: [] };
    return { eventId: `id:${await sha256HexString(named)}`, earlierIds: [named] };
  }

  const header = (...names: string[]) => names.map((name) => getHeaderCaseInsensitive(headers, name)).find((value) => value !== undefined);
  const deliveryHeader = header("x-webhook-delivery", "x-delivery-id", "x-event-id", "x-request-id");
  const signature = input.signatureHeader === null ? undefined : header(input.signatureHeader, "x-signature-ed25519", "x-signature", "x-hub-signature-256");
  return {
    eventId: `body:${await sha256HexString(rawBody)}`,
    earlierIds: [`sig:${await sha256HexString(signature ?? rawBody)}`, ...(deliveryHeader ? [deliveryHeader.trim()] : [])],
  };
}
