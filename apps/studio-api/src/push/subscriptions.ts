import type { D1Like, D1Statement } from "@tangebricks/sdk";
import { effectiveRateLimit, hitRateLimit, rateLimitStorageKey } from "@tangebricks/sdk";
import { z } from "zod";
import { vapidConfig } from "./vapid-config.ts";
import type { VapidEnv } from "./vapid-config.ts";

// Story 12.2 (architecture AD-8, AD-11; epic R9): web push subscriptions, stored per user and org, one row per device.
//
// A person turns push on for a device from Studio (12.6); the browser's PushSubscription (endpoint and keys) is stored
// here and read by the sender (12.7). Only the person's own signed-in session writes, lists or deletes their rows; the
// routes (routes/push.ts) refuse agents and non-members. The endpoint must be https on a closed list of browser push
// service hosts, so the sender can never be pointed at an arbitrary URL. Limits and cleanup need no cron: each
// subscribe drops the org's expired, stale (60 days unseen) and removed-member rows and keeps at most
// PUSH_MAX_DEVICES per user and org (the least recently seen goes). The sender applies the same rules on each send.

/** At most this many devices per user per org; subscribing an 11th drops the least recently seen. */
const PUSH_MAX_DEVICES = 10;
/** A device not seen (subscribed or refreshed) for this long is dropped. */
const PUSH_STALE_MS = 60 * 24 * 60 * 60 * 1000;
/** Per-user limits on subscribe and delete (the shared rate limiter; `PX_RATE_LIMITS` overrides by bucket). */
export const PUSH_RATE_LIMITS = {
  subscribe: { bucket: "push-subscribe", limit: 20, windowSeconds: 3600 },
  delete: { bucket: "push-delete", limit: 60, windowSeconds: 3600 },
} as const;

/**
 * The browser push services an endpoint may point at: Chrome and Chromium-based browsers (FCM), Firefox (Mozilla
 * autopush), Safari (Apple) and Edge on Windows (WNS, whose hosts vary by region under notify.windows.com).
 */
export const PUSH_HOSTS = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"]);
export const PUSH_HOST_SUFFIXES = [".notify.windows.com"];

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function base64UrlBytes(value: string): Uint8Array | null {
  if (!BASE64URL.test(value)) return null;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
    return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The one spelling an endpoint is checked, stored, hashed and matched in: the parsed URL's href, or null when it is
 * not an https URL of a known browser push service. The authority as sent must already be the plain lowercase-able
 * host: any userinfo (even empty), any port (even :443), percent-encoding, non-ASCII or a missing `//` is refused, so
 * no other spelling of an allowed host can pass the check and then differ from the stored key.
 */
export function canonicalPushEndpoint(raw: string): string | null {
  const trimmed = raw.trim();
  const authority = /^https:\/\/([^/?#]*)/i.exec(trimmed)?.[1]?.toLowerCase();
  if (authority === undefined || !/^[a-z0-9.-]+$/.test(authority)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== authority || url.port !== "" || url.username !== "" || url.password !== "") return null;
  const allowed = PUSH_HOSTS.has(authority) || PUSH_HOST_SUFFIXES.some((suffix) => authority.endsWith(suffix) && authority.length > suffix.length);
  return allowed ? url.href : null;
}

const endpointMessage = "The endpoint must be an https URL of a browser push service";
const EndpointSchema = z
  .string()
  .max(2048)
  .transform((value, ctx) => {
    const href = canonicalPushEndpoint(value);
    if (href === null) {
      ctx.addIssue({ code: "custom", message: endpointMessage });
      return z.NEVER;
    }
    return href;
  });

/** The latest instant a Date can hold (ms); a later expirationTime is refused rather than failing on toISOString. */
const MAX_DATE_MS = 8.64e15;

/** A P-256 public key as browsers send it: base64url of the 65-byte uncompressed point. */
function isP256PublicKey(value: string): boolean {
  const bytes = base64UrlBytes(value);
  return bytes !== null && bytes.length === 65 && bytes[0] === 0x04;
}

export const PushSubscribeBodySchema = z
  .object({
    endpoint: EndpointSchema,
    keys: z.object({ p256dh: z.string().max(128), auth: z.string().max(64) }).strict(),
    /** The browser's PushSubscription.expirationTime (epoch milliseconds), or null. */
    expirationTime: z.number().int().positive().max(MAX_DATE_MS).nullable().optional(),
    deviceLabel: z.string().max(80).optional(),
  })
  .strict();
export type PushSubscribeBody = z.infer<typeof PushSubscribeBodySchema>;

export const PushUnsubscribeBodySchema = z.object({ endpoint: EndpointSchema }).strict();

/** Why a subscription's keys can't be stored, in words for the AD-10 error; null when they can (the endpoint is checked by the schema). */
export function pushSubscriptionProblem(body: PushSubscribeBody): string | null {
  if (!isP256PublicKey(body.keys.p256dh)) return "keys.p256dh must be the browser's P-256 public key (base64url)";
  const auth = base64UrlBytes(body.keys.auth);
  if (!auth || auth.length !== 16) return "keys.auth must be the browser's 16-byte auth secret (base64url)";
  return null;
}

/**
 * The VAPID public key and its id (the first 16 hex characters of its sha256), or null when push is off. Story 12.3:
 * only when the whole configuration checks out (vapid-config.ts: the private key matches, the subject is set), so no
 * browser subscribes to a key Studio can't push with. Never the private key.
 */
export async function pushPublicKey(env: VapidEnv): Promise<{ publicKey: string; keyId: string } | null> {
  const config = await vapidConfig(env);
  return config ? { publicKey: config.publicKey, keyId: config.keyId } : null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface SubscriptionRow {
  id: string;
  endpoint: string;
  device_label: string | null;
  vapid_key_id: string;
  created_at: string;
  last_seen_at: string;
  last_success_at: string | null;
  expires_at: string | null;
}

/** What the API shows of a device: never the endpoint itself (a capability URL) or the keys, only its push host. */
export interface PushDevice {
  id: string;
  deviceLabel: string | null;
  pushService: string;
  keyId: string;
  createdAt: string;
  lastSeenAt: string;
  lastSuccessAt: string | null;
  expiresAt: string | null;
}

function toDevice(row: SubscriptionRow): PushDevice {
  let host = "";
  try {
    host = new URL(row.endpoint).hostname;
  } catch {
    host = "";
  }
  return {
    id: row.id,
    deviceLabel: row.device_label,
    pushService: host,
    keyId: row.vapid_key_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    lastSuccessAt: row.last_success_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Deletes the subscriptions nobody may keep in `orgId`: past the browser's expiry, not seen for PUSH_STALE_MS, or of
 * a user who is no longer a member. Run on each subscribe (and by the sender on each send).
 */
export function prunePushSubscriptions(db: D1Like, orgId: string, nowMs: number): D1Statement {
  const nowIso = new Date(nowMs).toISOString();
  const staleIso = new Date(nowMs - PUSH_STALE_MS).toISOString();
  return db
    .prepare(
      `DELETE FROM studio_push_subscriptions
       WHERE org_id = ?1
         AND ((expires_at IS NOT NULL AND expires_at <= ?2)
           OR last_seen_at < ?3
           OR NOT EXISTS (SELECT 1 FROM studio_org_members m WHERE m.org_id = ?1 AND m.user_id = studio_push_subscriptions.user_id))`,
    )
    .bind(orgId, nowIso, staleIso);
}

/**
 * Stores (or refreshes) this device's subscription for `userId` in `orgId`. The org and the endpoint's hash are the
 * key: the same browser subscribing again refreshes its own row (keys, label, key id, last seen, failures reset). A row
 * of another user for the same endpoint in the org is never changed: the answer is null (the route says the device is
 * in use; that person removes it, or it is dropped once they leave or it goes stale). Then at most PUSH_MAX_DEVICES per
 * user and org are kept.
 */
export async function upsertPushSubscription(
  db: D1Like,
  input: { userId: string; orgId: string; body: PushSubscribeBody; keyId: string; nowMs: number },
): Promise<PushDevice | null> {
  const nowIso = new Date(input.nowMs).toISOString();
  const endpointHash = await sha256Hex(input.body.endpoint);
  const expiresAt = typeof input.body.expirationTime === "number" ? new Date(input.body.expirationTime).toISOString() : null;
  const label = input.body.deviceLabel?.trim() || null;
  // Prune, store and cap in one batch (one transaction), so concurrent subscribes can't leave more than the cap.
  await db.batch([
    prunePushSubscriptions(db, input.orgId, input.nowMs),
    db
      .prepare(
        `INSERT INTO studio_push_subscriptions
         (id, user_id, org_id, endpoint, endpoint_hash, p256dh, auth, device_label, vapid_key_id, created_at, last_seen_at, failure_count, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(org_id, endpoint_hash) DO UPDATE SET
         p256dh = excluded.p256dh, auth = excluded.auth, device_label = excluded.device_label,
         vapid_key_id = excluded.vapid_key_id, last_seen_at = excluded.last_seen_at, failure_count = 0,
         expires_at = excluded.expires_at
       WHERE studio_push_subscriptions.user_id = excluded.user_id`,
      )
      .bind(
        `psub_${crypto.randomUUID()}`,
        input.userId,
        input.orgId,
        input.body.endpoint,
        endpointHash,
        input.body.keys.p256dh,
        input.body.keys.auth,
        label,
        input.keyId,
        nowIso,
        nowIso,
        expiresAt,
      ),
    // The cap: the least recently seen devices beyond PUSH_MAX_DEVICES go (this one was just seen).
    db
      .prepare(
        `DELETE FROM studio_push_subscriptions
       WHERE org_id = ?1 AND user_id = ?2 AND id NOT IN (
         SELECT id FROM studio_push_subscriptions WHERE org_id = ?1 AND user_id = ?2
         ORDER BY last_seen_at DESC, created_at DESC LIMIT ?3
       )`,
      )
      .bind(input.orgId, input.userId, PUSH_MAX_DEVICES),
  ]);
  const row = await db
    .prepare(
      `SELECT id, endpoint, device_label, vapid_key_id, created_at, last_seen_at, last_success_at, expires_at
       FROM studio_push_subscriptions WHERE org_id = ? AND user_id = ? AND endpoint_hash = ?`,
    )
    .bind(input.orgId, input.userId, endpointHash)
    .first<SubscriptionRow>();
  return row ? toDevice(row) : null;
}

/** The caller's own devices in `orgId`, most recently seen first. */
export async function listPushSubscriptions(db: D1Like, userId: string, orgId: string): Promise<PushDevice[]> {
  const rows = await db
    .prepare(
      `SELECT id, endpoint, device_label, vapid_key_id, created_at, last_seen_at, last_success_at, expires_at
       FROM studio_push_subscriptions WHERE org_id = ? AND user_id = ? ORDER BY last_seen_at DESC, created_at DESC`,
    )
    .bind(orgId, userId)
    .all<SubscriptionRow>();
  return (rows.results ?? []).map(toDevice);
}

/** Deletes one of the caller's own devices, by id or (the device itself) by its canonical endpoint. Whether a row went. */
export async function deletePushSubscription(db: D1Like, input: { userId: string; orgId: string } & ({ id: string } | { endpoint: string })): Promise<boolean> {
  const byId = "id" in input;
  const res = await db
    .prepare(`DELETE FROM studio_push_subscriptions WHERE org_id = ? AND user_id = ? AND ${byId ? "id" : "endpoint_hash"} = ?`)
    .bind(input.orgId, input.userId, byId ? input.id : await sha256Hex(input.endpoint))
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * Counts one subscribe or delete of `userId` (the shared limiter, keyed by user). Null when allowed; otherwise the
 * seconds to wait. A limiter that cannot count lets the request through (logged), as Studio's non-auth limits do.
 */
export async function pushRateLimited(
  db: D1Like,
  env: Record<string, unknown>,
  rule: (typeof PUSH_RATE_LIMITS)[keyof typeof PUSH_RATE_LIMITS],
  userId: string,
): Promise<number | null> {
  try {
    const { limit, windowSeconds } = effectiveRateLimit(rule, env.PX_RATE_LIMITS);
    const result = await hitRateLimit(db, await rateLimitStorageKey(rule.bucket, `user:${userId}`), limit, windowSeconds);
    return result.allowed ? null : result.retryAfter;
  } catch (error) {
    console.error(`rate limiter "${rule.bucket}" unavailable:`, error instanceof Error ? error.message : error);
    return null;
  }
}
