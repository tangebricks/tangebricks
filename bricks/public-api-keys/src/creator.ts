import type { D1Like, TwoFactorRuleImpact } from "@tangebricks/sdk";
import { readWithTwoFactorRule, systemScope, twoFactorRuleCovers, usersWithTwoFactor } from "@tangebricks/sdk";

// A key acts for the person who made it and never gives more than they have now (stories 1.11 and 14.32). This module reads
// a key together with its creator's membership, in one query, and says what stops it.

/** Workspace role order, used for the creation ceiling and the creator re-check. */
export const ROLE_RANK: Record<string, number> = { member: 1, admin: 2, owner: 3 };

/**
 * Why a key that is neither revoked nor expired is refused:
 *   - `membership_ended`: its creator left the workspace since (or none is recorded). For good, also when they join again.
 *   - `creator_role`: its creator's role is now below the key's. Until they have that role again.
 *   - `creator_two_factor`: the workspace requires two-factor sign-in of its creator. Until they turn it on.
 */
export type KeyStopReason = "membership_ended" | "creator_role" | "creator_two_factor";

export interface KeyRow {
  id: string;
  workspace_id: string;
  key_prefix: string;
  name: string;
  scopes_json: string;
  role: string;
  created_by: string | null;
  revoked: number;
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
  idempotency_request?: string | null;
}

/** A key with what its creator is in its workspace now; `creator_role` is null when they are not a member. */
export interface KeyWithCreator extends KeyRow {
  creator_role: string | null;
  workspace_suspended: number | null;
  two_factor_rule: string | null;
  same_membership: number;
}

/** What the host's workspace tables have: an app's own views over its tables may lack either column. */
interface Columns {
  rule: boolean;
  joinedAt: boolean;
}

/** Runs a query with both columns, and again without one the tables do not have. */
async function readWithColumns<T>(read: (has: Columns) => Promise<T>): Promise<T> {
  try {
    return await readWithTwoFactorRule((rule) => read({ rule, joinedAt: true }));
  } catch (error) {
    if (!/no such column: \S*joined_at/i.test(error instanceof Error ? error.message : String(error))) throw error;
    return readWithTwoFactorRule((rule) => read({ rule, joinedAt: false }));
  }
}

/** A membership's identity, always compared as text: a view may give a number, which changes its form on the way through D1. */
const MEMBERSHIP_ID = "CAST(m.joined_at AS TEXT)";

/** When the membership began, as a Julian day; a view may give Unix seconds or milliseconds. */
const MEMBERSHIP_BEGAN =
  "CASE WHEN typeof(m.joined_at) NOT IN ('integer', 'real') OR m.joined_at < 5373485 THEN julianday(m.joined_at) " +
  "WHEN m.joined_at < 100000000000 THEN julianday(m.joined_at, 'unixepoch') ELSE julianday(m.joined_at / 1000.0, 'unixepoch') END";

/**
 * Whether the creator's membership is the one the key was made in. A key from before migration 0004 has no `member_since`: it
 * then counts when it was made after the membership began, give or take 5 seconds, since the Worker's clock wrote one time and
 * the database's the other. Where the app's own `mw_members` view has no readable `joined_at`, memberships cannot be told apart
 * and the key counts, as before.
 */
const SAME_MEMBERSHIP =
  `CASE WHEN m.joined_at IS NULL THEN 1 WHEN k.member_since IS NOT NULL THEN k.member_since = ${MEMBERSHIP_ID} ` +
  `ELSE COALESCE(julianday(k.created_at) + 5.0 / 86400 >= ${MEMBERSHIP_BEGAN}, 1) END`;

type KeyFilter = "k.key_hash = ? AND k.revoked = 0" | "k.workspace_id = ?" | "k.workspace_id = ? AND k.idempotency_key = ?";

/** The keys that match, newest first, each with its creator's membership. Throws in an app without workspace tables. */
export async function keysWithCreator(db: D1Like, where: KeyFilter, params: readonly string[]): Promise<KeyWithCreator[]> {
  // tenant-lint: allow `where` is one of KeyFilter: the key's own secret hash, before its workspace is known, or a bound workspace_id
  const { results } = await readWithColumns((has) =>
    systemScope(db, "API keys with their creators' memberships")
      .raw(
        "SELECT k.*, m.role AS creator_role, w.suspended AS workspace_suspended, " +
          `${has.rule ? "w.two_factor_rule" : "NULL"} AS two_factor_rule, ${has.joinedAt ? SAME_MEMBERSHIP : "1"} AS same_membership FROM key_api_keys k ` +
          "LEFT JOIN mw_workspaces w ON w.id = k.workspace_id LEFT JOIN mw_members m ON m.workspace_id = w.id AND m.user_id = k.created_by " +
          `WHERE ${where} ORDER BY k.created_at DESC`,
        [...params],
      )
      .all<KeyWithCreator>(),
  );
  return results;
}

/** An app that runs its own workspace guard has no such tables. No key can be used there (as before), only managed. */
const noWorkspaceTables = (error: unknown): boolean => /no such table: \W*mw_/i.test(error instanceof Error ? error.message : String(error));

/** `keysWithCreator` for listing and replays: an app without workspace tables gets the keys as they are stored. */
export async function keysToManage(db: D1Like, where: KeyFilter, params: readonly string[]): Promise<KeyWithCreator[]> {
  try {
    return await keysWithCreator(db, where, params);
  } catch (error) {
    if (!noWorkspaceTables(error)) throw error;
    // tenant-lint: allow the same KeyFilter as above; both callers bind a workspace_id
    const { results } = await systemScope(db, "API keys of an app without workspace tables")
      .raw(
        "SELECT k.*, 'owner' AS creator_role, 0 AS workspace_suspended, NULL AS two_factor_rule, 1 AS same_membership FROM key_api_keys k " +
          `WHERE ${where} ORDER BY k.created_at DESC`,
        [...params],
      )
      .all<KeyWithCreator>();
    return results;
  }
}

interface CreatorMembership {
  role: string;
  joined_at: string | null;
  two_factor_rule: string | null;
}

/** The membership a new key will belong to, with the workspace's two-factor rule; null when the creator is not a member. */
export async function creatorMembership(db: D1Like, workspaceId: string, creator: { userId: string; role: string }): Promise<CreatorMembership | null> {
  try {
    return await readWithColumns((has) =>
      systemScope(db, "API key creator's membership")
        .raw(
          `SELECT m.role AS role, ${has.joinedAt ? MEMBERSHIP_ID : "NULL"} AS joined_at, ${has.rule ? "w.two_factor_rule" : "NULL"} AS two_factor_rule ` +
            "FROM mw_members m JOIN mw_workspaces w ON w.id = m.workspace_id WHERE m.workspace_id = ? AND m.user_id = ?",
          [workspaceId, creator.userId],
        )
        .first<CreatorMembership>(),
    );
  } catch (error) {
    if (noWorkspaceTables(error)) return { role: creator.role, joined_at: null, two_factor_rule: null };
    throw error;
  }
}

/** True when the key's creator is no longer in the membership the key was made in. */
export const membershipEnded = (row: KeyWithCreator): boolean => !row.creator_role || row.same_membership !== 1;

/** What stops each key, under the workspace's own rule or under `rule`. Asks for second factors only when a rule covers someone. */
export async function stopReasons(db: D1Like, rows: readonly KeyWithCreator[], rule?: string): Promise<(KeyStopReason | null)[]> {
  const before = rows.map((row): KeyStopReason | "ask" | null => {
    if (membershipEnded(row)) return "membership_ended";
    if ((ROLE_RANK[row.creator_role!] ?? 0) < (ROLE_RANK[row.role] ?? Number.POSITIVE_INFINITY)) return "creator_role";
    return twoFactorRuleCovers(rule ?? row.two_factor_rule, row.creator_role!) ? "ask" : null;
  });
  const enrolled = await usersWithTwoFactor(
    db,
    rows.filter((_, i) => before[i] === "ask").map((row) => row.created_by!),
  );
  return before.map((reason, i) => (reason !== "ask" ? reason : enrolled.has(rows[i]!.created_by!) ? null : "creator_two_factor"));
}

export const isExpired = (row: Pick<KeyRow, "expires_at">): boolean => Boolean(row.expires_at) && !(new Date(row.expires_at!).getTime() > Date.now());

/**
 * Capability `two-factor-rule-impact`: the keys that work now and would stop under another two-factor rule. multi-workspace
 * names them before it changes the rule.
 */
export const apiKeyRuleImpact: TwoFactorRuleImpact = {
  async stoppedBy(db, workspaceId, rule) {
    const rows = (await keysWithCreator(db, "k.workspace_id = ?", [workspaceId])).filter((row) => row.revoked === 0 && !isExpired(row));
    const now = await stopReasons(db, rows);
    const then = await stopReasons(db, rows, rule);
    return rows.filter((_, i) => now[i] === null && then[i] !== null).map((row) => ({ id: row.id, name: row.name, createdBy: row.created_by! }));
  },
};
