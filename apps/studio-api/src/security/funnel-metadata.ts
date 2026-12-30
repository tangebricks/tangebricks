// What a client may attach to an onboarding or connect-funnel event. The events are kept for analytics and every member
// of the organization can read them, so the metadata is small and anything that looks like a credential is redacted.
import { z } from "zod";
import { redactTelemetryPayload } from "@tangebricks/telemetry";

export const FUNNEL_METADATA_MAX_BYTES = 2048;

/** A Cloudflare API token has no shape of its own (40 letters, digits, "-" and "_"), so any long unbroken value goes. */
const LONG_OPAQUE_VALUE = { kind: "long_value", regex: /[A-Za-z0-9_+/=-]{32,}/g };

function redactKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key.replace(LONG_OPAQUE_VALUE.regex, "[REDACTED:long_value]"), redactKeys(v)]));
}

/** A short label sent with an event (its template, its source), stored with the metadata. */
export const FunnelLabelSchema = z
  .string()
  .min(1)
  .max(128)
  .transform((label) => String(redactTelemetryPayload(label, { valuePatterns: [LONG_OPAQUE_VALUE] })));

export const FunnelMetadataSchema = z
  .record(z.string(), z.unknown())
  .refine((metadata) => new TextEncoder().encode(JSON.stringify(metadata)).byteLength <= FUNNEL_METADATA_MAX_BYTES, {
    message: `metadata must be at most ${FUNNEL_METADATA_MAX_BYTES} bytes of JSON`,
  })
  .transform((metadata) => redactKeys(redactTelemetryPayload(metadata, { valuePatterns: [LONG_OPAQUE_VALUE] })) as Record<string, unknown>);
