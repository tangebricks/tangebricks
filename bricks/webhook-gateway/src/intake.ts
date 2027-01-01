// The public intake routes: how much of a body is read, and what counts towards a sender's rate limit.
import {
  RATE_LIMITS_ENV,
  RATE_LIMIT_SWEEP_PROBABILITY,
  effectiveRateLimit,
  hitRateLimit,
  rateLimitStorageKey,
  type D1Like,
  type RateLimitResult,
} from "@tangebricks/sdk";

/** The largest body the intake routes read: 256 KB. */
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

/** The limits the manifest declares with `countedBy: "brick"`. */
export const WEBHOOK_LIMITS = {
  subscription: { bucket: "webhook-in", limit: 300, windowSeconds: 60 },
  endpoint: { bucket: "webhook-ingress", limit: 300, windowSeconds: 60 },
} as const;

/** The request's body as text, or null when it is larger than MAX_WEBHOOK_BODY_BYTES, whatever its content-length says. */
export async function readWebhookBody(req: { raw: Request; text(): Promise<string> }): Promise<string | null> {
  if (Number(req.raw.headers.get("content-length") ?? 0) > MAX_WEBHOOK_BODY_BYTES) return null;
  if (req.raw.bodyUsed) {
    // A middleware of the app has read the body before; Hono kept the text.
    const text = await req.text();
    return new TextEncoder().encode(text).byteLength > MAX_WEBHOOK_BODY_BYTES ? null : text;
  }
  if (!req.raw.body) return "";
  const reader = (req.raw.body as ReadableStream<Uint8Array>).getReader();
  // A byte order mark stays: the sender signed it too.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_WEBHOOK_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Counts one genuine new event of `id`; called after the signature check, so nobody else can use up the sender's allowance.
 * Null when the limiter cannot count: the event is then taken, as with the SDK's own limiter.
 */
export async function countWebhook(env: unknown, rule: (typeof WEBHOOK_LIMITS)[keyof typeof WEBHOOK_LIMITS], id: string): Promise<RateLimitResult | null> {
  const vars = (env ?? {}) as Record<string, unknown>;
  try {
    const { limit, windowSeconds } = effectiveRateLimit(rule, vars[RATE_LIMITS_ENV]);
    const sweep = Math.random() < RATE_LIMIT_SWEEP_PROBABILITY;
    return await hitRateLimit(vars.DB as D1Like, await rateLimitStorageKey(rule.bucket, `verified:${id}`), limit, windowSeconds, Date.now(), { sweep });
  } catch (error) {
    console.error(`rate limiter "${rule.bucket}" unavailable:`, error instanceof Error ? error.message : error);
    return null;
  }
}
