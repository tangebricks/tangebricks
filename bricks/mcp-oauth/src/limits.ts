import {
  RATE_LIMITS_ENV,
  RATE_LIMIT_SWEEP_PROBABILITY,
  effectiveRateLimit,
  hitRateLimit,
  rateLimitClientIp,
  rateLimitIpKey,
  rateLimitStorageKey,
} from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";

// A hosted MCP client calls for all its users from a few addresses, and an office shares one. So an address is only counted
// for requests that carry nothing this app issued; those are refused by a MAC check, without a lookup. A genuine code or
// token is counted by the connection or token it is, and by the client that sends it, so nobody else's requests use that up,
// not even those another client sends with a stolen one. When it turns out to be of no connection of that client, it counts for
// the address as well: client ids are free, so they alone would be no limit. The numbers can be changed per
// bucket with PX_RATE_LIMITS. The limits of registration and of the consent page are in the manifest (`rateLimits`).

interface Limit {
  bucket: string;
  limit: number;
  windowSeconds: number;
}

/** /token and /revoke, per address: no client id, code or token of this app, or none of a connection of this client. */
export const UNKNOWN_LIMIT: Limit = { bucket: "mcp-oauth-unknown-ip", limit: 300, windowSeconds: 600 };
/** /token, per connection, kind and client. A client needs one code, then a refresh an hour or at each start. */
export const EXCHANGE_LIMIT: Limit = { bucket: "mcp-oauth-exchange-connection", limit: 60, windowSeconds: 600 };
/** /revoke, per token and client. */
export const REVOKE_LIMIT: Limit = { bucket: "mcp-oauth-revoke-token", limit: 20, windowSeconds: 600 };
/** /mcp, per address: a token this app did not issue. */
export const UNKNOWN_ACCESS_LIMIT: Limit = { bucket: "mcp-oauth-access-ip", limit: 600, windowSeconds: 60 };
/**
 * /mcp, per genuine token, before it is looked up. Above the 120 a minute one person has in one workspace (`mcp-key`), so it
 * only ever stops a token that has expired or ended and is still being sent.
 */
export const ACCESS_LIMIT: Limit = { bucket: "mcp-oauth-access-token", limit: 600, windowSeconds: 60 };

export type Counted = { ok: true } | { ok: false; status: 429 | 503; retryAfter: number };

/** Counts one request by `key`. Fails closed: when it cannot be counted, the request is refused with 503. */
export async function countRequest(env: unknown, limit: Limit, key: string): Promise<Counted> {
  const vars = (env ?? {}) as Record<string, unknown>;
  try {
    const { limit: most, windowSeconds } = effectiveRateLimit(limit, vars[RATE_LIMITS_ENV]);
    const sweep = Math.random() < RATE_LIMIT_SWEEP_PROBABILITY;
    const hit = await hitRateLimit(vars.DB as D1Like, await rateLimitStorageKey(limit.bucket, key), most, windowSeconds, Date.now(), { sweep });
    return hit.allowed ? { ok: true } : { ok: false, status: 429, retryAfter: hit.retryAfter };
  } catch (error) {
    console.error(`mcp-oauth: rate limiter "${limit.bucket}" unavailable:`, error instanceof Error ? error.message : error);
    return { ok: false, status: 503, retryAfter: 60 };
  }
}

/** How long a consent page can be answered. */
export const FORM_TTL_MS = 600_000;

/**
 * True for the first answer to a consent form and never again, also when two arrive at once. It is the limiter's counter with
 * a limit of one, in the window the form was made in, so every answer meets the same row; the row outlives the form.
 */
export async function firstAnswer(db: D1Like, form: { id: string; madeAt: number }): Promise<boolean> {
  const hit = await hitRateLimit(db, await rateLimitStorageKey("mcp-oauth-form", form.id), 1, 3600, form.madeAt);
  return hit.allowed;
}

export const addressOf = (request: Request) => `ip:${rateLimitIpKey(rateLimitClientIp(request.headers))}`;
