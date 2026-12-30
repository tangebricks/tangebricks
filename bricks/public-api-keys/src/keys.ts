import type { D1Like } from "@tangebricks/sdk";
import { scoped, twoFactorRuleCovers, usersWithTwoFactor } from "@tangebricks/sdk";
import { ROLE_RANK, creatorMembership, isExpired, keysToManage, keysWithCreator, membershipEnded, stopReasons } from "./creator.ts";
import type { KeyRow, KeyStopReason, KeyWithCreator } from "./creator.ts";

function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toHex(digest);
}

/** The workspace role a key acts with. There are no owner keys. */
export type ApiKeyRole = "member" | "admin";

/** Workspace roles that may create, list and revoke keys. */
export const KEY_MANAGER_ROLES: readonly string[] = Object.freeze(["owner", "admin"]);

/**
 * The scope sets a key can be created with: `["*"]` (full access at the key's role, the default) or `["read"]` (safe
 * methods only: GET, HEAD, OPTIONS). The identity step enforces `read`; `requireScope` is there for bricks that want more.
 */
export const KEY_SCOPE_SETS: ReadonlyArray<readonly string[]> = Object.freeze([Object.freeze(["*"]), Object.freeze(["read"])]);

/** The longest a key may live, in days. */
export const MAX_KEY_EXPIRES_DAYS = 3650;

/** True when `scopes` is one of `KEY_SCOPE_SETS`. */
export function isAllowedScopeSet(scopes: readonly string[]): boolean {
  return KEY_SCOPE_SETS.some((set) => set.length === scopes.length && set.every((s, i) => scopes[i] === s));
}

/** True when a key with these scopes may make a request with this method. */
export function scopesAllowMethod(scopes: readonly string[], method: string): boolean {
  if (scopes.includes("*")) return true;
  return scopes.includes("read") && ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

export interface ApiKeyRecord {
  id: string;
  workspace_id: string;
  key_prefix: string;
  name: string;
  scopes: string[];
  role: ApiKeyRole;
  created_by: string | null;
  revoked: boolean;
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
  /** Story 14.32: why the key is refused although it is neither revoked nor expired; null while nothing stops it. */
  stopped_reason: KeyStopReason | null;
}

/** What `checkKey` answers. Only a key that would work otherwise is told that its creator needs two-factor sign-in. */
export type KeyCheck = ({ ok: true } & AuthenticatedApiKey) | { ok: false; reason: "invalid" | "creator_two_factor" };

/** A key that passed authentication, with the suspension state of its workspace. */
export interface AuthenticatedApiKey {
  key: ApiKeyRecord;
  workspaceSuspended: boolean;
}

export interface CreateKeyInput {
  name: string;
  scopes?: string[];
  expiresDays?: number;
  /** The key's role. Defaults to "member". */
  role?: ApiKeyRole;
  /** The person creating the key and their verified workspace role. Never an API key. */
  creator: { userId: string; role: string };
  /**
   * The request's Idempotency-Key (story 3.2). The key is created once per `(workspace, idempotencyKey)`: a retry with
   * the same name, scopes, role and expiry gets the stored key back without its secret (`replayed`); the same
   * idempotency key with anything else is refused (`IDEMPOTENCY_KEY_REUSED`, 409), and a retry after the key it made was
   * revoked is refused too (`IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY`, 409): send a new Idempotency-Key.
   */
  idempotencyKey?: string;
}

/** What `createKey` answers. A replay carries no `rawKey`: the secret is shown on the first answer only. */
export type CreateKeyResult =
  | { ok: true; replayed: false; rawKey: string; key: ApiKeyRecord }
  | { ok: true; replayed: true; rawKey: null; key: ApiKeyRecord }
  | { ok: false; error: string; code: number; errorCode: string };

/** The stored scopes, or null when the stored value is not a JSON array of strings. */
function parseScopes(json: string): string[] | null {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) && value.every((s) => typeof s === "string") ? (value as string[]) : null;
  } catch {
    return null;
  }
}

function toRecord(row: KeyRow, stopped: KeyStopReason | null = null): ApiKeyRecord {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    key_prefix: row.key_prefix,
    name: row.name,
    scopes: parseScopes(row.scopes_json) ?? [],
    role: row.role === "admin" ? "admin" : "member",
    created_by: row.created_by,
    revoked: row.revoked === 1,
    last_used_at: row.last_used_at,
    expires_at: row.expires_at,
    created_at: row.created_at,
    stopped_reason: stopped,
  };
}

export class ApiKeyService {
  private readonly db: D1Like;

  constructor(db: D1Like) {
    this.db = db;
  }

  /**
   * Generates a new API key. The rawKey is returned ONLY on creation and never stored; only its SHA-256 hash is.
   * The creator must be an owner or admin of the workspace who meets its two-factor rule, and the key's role can never
   * exceed the creator's. The key belongs to the creator's current membership and ends with it.
   */
  async createKey(workspaceId: string, input: CreateKeyInput): Promise<CreateKeyResult> {
    const name = input.name.trim();
    if (!name || name.length > 100) {
      return { ok: false, error: "Key name must be between 1 and 100 characters", code: 400, errorCode: "VALIDATION_ERROR" };
    }
    const scopes = input.scopes ?? ["*"];
    if (!isAllowedScopeSet(scopes)) {
      return { ok: false, error: 'Scopes must be ["*"] or ["read"]', code: 400, errorCode: "VALIDATION_ERROR" };
    }
    if (input.expiresDays !== undefined && (!Number.isInteger(input.expiresDays) || input.expiresDays < 1 || input.expiresDays > MAX_KEY_EXPIRES_DAYS)) {
      return { ok: false, error: `expiresDays must be a whole number from 1 to ${MAX_KEY_EXPIRES_DAYS}`, code: 400, errorCode: "VALIDATION_ERROR" };
    }
    const role: ApiKeyRole = input.role ?? "member";
    if (role !== "member" && role !== "admin") return { ok: false, error: "Key role must be member or admin", code: 400, errorCode: "VALIDATION_ERROR" };
    const creatorRank = ROLE_RANK[input.creator.role] ?? 0;
    if (!input.creator.userId || !KEY_MANAGER_ROLES.includes(input.creator.role)) {
      return { ok: false, error: "Only a workspace owner or admin can create API keys", code: 403, errorCode: "FORBIDDEN" };
    }
    if (ROLE_RANK[role]! > creatorRank) {
      return { ok: false, error: "A key's role cannot exceed its creator's role", code: 403, errorCode: "ROLE_ABOVE_CREATOR" };
    }
    if (input.idempotencyKey !== undefined && (input.idempotencyKey.length < 1 || input.idempotencyKey.length > 200)) {
      return { ok: false, error: "Idempotency-Key must be 1 to 200 characters", code: 400, errorCode: "VALIDATION_ERROR" };
    }

    // The request's fingerprint: a retry must ask for the same key to get it back.
    const request = input.idempotencyKey ? await sha256Hex(JSON.stringify([name, scopes, role, input.expiresDays ?? null, input.creator.userId])) : undefined;
    const settle = (row: KeyWithCreator): CreateKeyResult => {
      if (row.idempotency_request !== request) {
        return { ok: false, error: "This Idempotency-Key was already used for a different API key", code: 409, errorCode: "IDEMPOTENCY_KEY_REUSED" };
      }
      // The key this Idempotency-Key made has since been revoked. Answering it as a replay would hand back a dead key and
      // create nothing; the client must send a new Idempotency-Key to get a new key.
      if (row.revoked === 1) {
        return {
          ok: false,
          error: "The API key made with this Idempotency-Key has been revoked; send a new Idempotency-Key to create another",
          code: 409,
          errorCode: "IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY",
        };
      }
      if (membershipEnded(row)) {
        return {
          ok: false,
          error: "The API key made with this Idempotency-Key ended with its creator's membership; send a new Idempotency-Key to create another",
          code: 409,
          errorCode: "IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY",
        };
      }
      return { ok: true, replayed: true, rawKey: null, key: toRecord(row) };
    };
    const findByIdempotencyKey = async () =>
      (await keysToManage(this.db, "k.workspace_id = ? AND k.idempotency_key = ?", [workspaceId, input.idempotencyKey!]))[0];
    // Read before the key is stored: if the membership ends in between, the key is already ended.
    const membership = await creatorMembership(this.db, workspaceId, input.creator);
    // Their role as it is now: the caller's was read earlier in the request.
    if (!membership || !KEY_MANAGER_ROLES.includes(membership.role))
      return { ok: false, error: "Only a workspace owner or admin can create API keys", code: 403, errorCode: "FORBIDDEN" };
    if (twoFactorRuleCovers(membership.two_factor_rule, membership.role) && (await usersWithTwoFactor(this.db, [input.creator.userId])).size === 0) {
      return {
        ok: false,
        error: "This workspace requires two-factor sign-in: turn it on for your account first",
        code: 403,
        errorCode: "TWO_FACTOR_SETUP_REQUIRED",
      };
    }
    if (input.idempotencyKey) {
      const existing = await findByIdempotencyKey();
      if (existing) return settle(existing);
    }

    const randomBytes = new Uint8Array(24);
    crypto.getRandomValues(randomBytes);
    const entropy = toHex(randomBytes);
    const rawKey = `sk_live_${entropy}`;
    const keyPrefix = rawKey.substring(0, 16); // e.g. "sk_live_a1b2c3d4"
    const keyHash = await sha256Hex(rawKey);

    const id = `key_${crypto.randomUUID().replace(/-/g, "")}`;
    const now = new Date().toISOString();
    const expiresAt = input.expiresDays ? new Date(Date.now() + input.expiresDays * 86400 * 1000).toISOString() : null;

    try {
      await scoped(this.db, workspaceId).insert("key_api_keys", {
        id,
        key_prefix: keyPrefix,
        key_hash: keyHash,
        name,
        scopes_json: JSON.stringify(scopes),
        role,
        created_by: input.creator.userId,
        member_since: membership.joined_at,
        revoked: 0,
        expires_at: expiresAt,
        created_at: now,
        ...(input.idempotencyKey ? { idempotency_key: input.idempotencyKey, idempotency_request: request } : {}),
      });
    } catch (err) {
      // Two racing requests with one Idempotency-Key: the unique index (migration 0003) refuses the second insert, which
      // then answers with the winner's key.
      const msg = err instanceof Error ? err.message : String(err);
      if (!input.idempotencyKey || !/UNIQUE constraint failed: key_api_keys\.workspace_id, key_api_keys\.idempotency_key/.test(msg)) throw err;
      const winner = await findByIdempotencyKey();
      if (!winner) throw err;
      return settle(winner);
    }

    return {
      ok: true,
      replayed: false,
      rawKey,
      key: {
        id,
        workspace_id: workspaceId,
        key_prefix: keyPrefix,
        name,
        scopes,
        role,
        created_by: input.creator.userId,
        revoked: false,
        last_used_at: null,
        expires_at: expiresAt,
        created_at: now,
        stopped_reason: null,
      },
    };
  }

  /**
   * Authenticates an API key by its hash. `invalid` when the key is unknown, revoked or expired, when its creator is no longer
   * in the membership it was made in or has fallen below the key's role, or when its stored scopes are corrupt.
   * `creator_two_factor` when only the workspace's two-factor rule stops it (story 14.32). One query, and one more only when
   * the workspace has a rule that covers the creator. Does not record the use; see `touch`. Throws when the database fails
   * (the caller answers 503, never the session).
   */
  async checkKey(rawKey: string): Promise<KeyCheck> {
    const invalid: KeyCheck = { ok: false, reason: "invalid" };
    if (!rawKey || !rawKey.startsWith("sk_live_") || rawKey.length < 32) return invalid;

    const [row] = await keysWithCreator(this.db, "k.key_hash = ? AND k.revoked = 0", [await sha256Hex(rawKey)]);
    if (!row || isExpired(row) || parseScopes(row.scopes_json) === null) return invalid;
    const [stopped] = await stopReasons(this.db, [row]);
    if (stopped) return stopped === "creator_two_factor" ? { ok: false, reason: stopped } : invalid;
    return { ok: true, key: toRecord(row), workspaceSuspended: Boolean(row.workspace_suspended) };
  }

  /** `checkKey`, or null for a key that is refused for any reason. */
  async authenticate(rawKey: string): Promise<AuthenticatedApiKey | null> {
    const check = await this.checkKey(rawKey);
    return check.ok ? { key: check.key, workspaceSuspended: check.workspaceSuspended } : null;
  }

  /** `authenticate`, returning only the key. */
  async validateKey(rawKey: string): Promise<ApiKeyRecord | null> {
    return (await this.authenticate(rawKey))?.key ?? null;
  }

  /**
   * Records that a key was used, at most once a minute: the write happens only when the stored value is older than 60
   * seconds. Returns whether it wrote. Best effort: callers do not wait on it.
   */
  async touch(workspaceId: string, keyId: string, nowMs: number = Date.now()): Promise<boolean> {
    const cutoff = new Date(nowMs - 60_000).toISOString();
    const res = await scoped(this.db, workspaceId).update(
      "key_api_keys",
      { last_used_at: new Date(nowMs).toISOString() },
      "id = ? AND COALESCE(last_used_at, '') < ?",
      [keyId, cutoff],
    );
    return res.meta.changes > 0;
  }

  /**
   * Revokes an API key immediately.
   */
  async revokeKey(workspaceId: string, keyId: string): Promise<boolean> {
    const res = await scoped(this.db, workspaceId).update("key_api_keys", { revoked: 1 }, "id = ?", [keyId]);

    return res.meta.changes > 0;
  }

  /**
   * Lists masked API keys in a workspace, each with what stops it now, if anything.
   */
  async listKeys(workspaceId: string): Promise<ApiKeyRecord[]> {
    const rows = await keysToManage(this.db, "k.workspace_id = ?", [workspaceId]);
    const stopped = await stopReasons(this.db, rows);
    return rows.map((row, i) => toRecord(row, row.revoked === 1 || isExpired(row) ? null : stopped[i]));
  }
}
