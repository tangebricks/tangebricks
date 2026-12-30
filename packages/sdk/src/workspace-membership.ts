import { auditStatementWhen, auditStatementsOnly } from "./audit-statement.ts";
import type { AuditStatement } from "./audit-statement.ts";
import type { D1Like } from "./d1.ts";
import { systemScope } from "./scoped.ts";

/** A user's membership row in a workspace, as the multi-workspace brick stores it. */
export interface WorkspaceMembership {
  role: string;
  suspended: boolean;
}

/**
 * The multi-workspace membership lookup (the same query `workspaceMiddleware` runs): the caller's role in `workspaceId`,
 * or null when they are not a member. Used by identity bricks that map a token to a workspace (oidc-verify).
 */
export async function findWorkspaceMembership(db: D1Like, workspaceId: string, userId: string): Promise<WorkspaceMembership | null> {
  const row = await systemScope(db, "workspace membership check")
    .raw(
      "SELECT m.role AS role, w.suspended AS suspended FROM mw_members m JOIN mw_workspaces w ON m.workspace_id = w.id WHERE m.workspace_id = ? AND m.user_id = ?",
      [workspaceId, userId],
    )
    .first<{ role: string; suspended: number }>();
  if (!row) return null;
  return { role: row.role, suspended: Boolean(row.suspended) };
}

/** The moment in a time column as a Julian day. An app's own view may give Unix seconds or milliseconds instead of text. */
const momentSql = (column: string): string =>
  `CASE WHEN typeof(${column}) NOT IN ('integer', 'real') OR ${column} < 5373485 THEN julianday(${column}) ` +
  `WHEN ${column} < 100000000000 THEN julianday(${column}, 'unixepoch') ELSE julianday(${column} / 1000.0, 'unixepoch') END`;

/**
 * SQL that is 1 when a row made at `madeAt` was made after the membership with `joinedAt` (`mw_members.joined_at`) began, so
 * during it: a person who left and joined again has a later one. 5 seconds are allowed, since the Worker's clock may have
 * written one time and the database's the other. Also 1 where either time is missing or cannot be read: memberships cannot be
 * told apart there. Both arguments are column names from the caller's own code, never input.
 */
export const madeDuringMembershipSql = (madeAt: string, joinedAt: string): string =>
  `COALESCE(${momentSql(madeAt)} + 5.0 / 86400 >= ${momentSql(joinedAt)}, 1)`;

/** A member of a workspace and the address their account has. */
export interface WorkspaceContact {
  userId: string;
  role: string;
  email: string;
}

/**
 * Story 14.11: a workspace's members with their account's email address, for a brick that has to write to the ones who
 * hold a permission (it decides who; this only lists them). Only members with a verified address. At most `limit`, owners first. Empty for a suspended or
 * unknown workspace, and for a host without multi-workspace's or core-auth's tables.
 */
export async function listWorkspaceContacts(db: D1Like, workspaceId: string, limit = 100): Promise<WorkspaceContact[]> {
  const tables = await db
    .prepare("SELECT COUNT(DISTINCT name) AS n FROM sqlite_master WHERE type IN ('table', 'view') AND name IN ('mw_members', 'mw_workspaces', 'user')")
    .first<{ n: number }>();
  if (tables?.n !== 3) return [];
  return (
    await systemScope(db, "the members a workspace's billing emails go to")
      .raw(
        'SELECT m.user_id AS userId, m.role AS role, u.email AS email FROM mw_members m JOIN mw_workspaces w ON w.id = m.workspace_id JOIN "user" u ON u.id = m.user_id ' +
          "WHERE m.workspace_id = ? AND w.suspended = 0 AND u.emailVerified = 1 ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, m.user_id LIMIT ?",
        [workspaceId, limit],
      )
      .all<WorkspaceContact>()
  ).results;
}

/** A workspace's own state, as the multi-workspace brick stores it. */
export interface WorkspaceState {
  suspended: boolean;
  /**
   * Story 2.6: why it is suspended (`mw_workspaces.suspended_reason`): `"deleting"` while the workspace delete (story
   * 1.10) is fenced in, `"operator"` for an operator suspension, null when not suspended or unknown.
   */
  reason: string | null;
  /** Story 2.6: true while a delete is in progress (`suspended_reason = "deleting"`); nothing may change it then. */
  deleting: boolean;
  /**
   * False when the database has no workspace registry (`mw_workspaces`): a host that runs its own workspace guard
   * instead of the multi-workspace brick. Nothing was checked then, and `suspended` is false.
   */
  checked: boolean;
}

/** The workspace registry table the multi-workspace brick creates. */
export const WORKSPACE_REGISTRY_TABLE = "mw_workspaces";

// Only a positive answer is cached: a registry created later (a migration) is still found.
const registryKnown = new WeakSet<object>();

/**
 * Story 2.5: whether this database has the workspace registry (`mw_workspaces`), read from `sqlite_master` once per
 * database object and cached once found. A view of that name counts (story 2.8: an app that keeps its own workspace
 * tables exposes them to the bricks as `mw_*` views; see docs/adopting-existing-tables.md).
 */
export async function hasWorkspaceRegistry(db: D1Like): Promise<boolean> {
  if (registryKnown.has(db)) return true;
  const row = await db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?")
    .bind(WORKSPACE_REGISTRY_TABLE)
    .first<{ present: number }>();
  if (row) registryKnown.add(db);
  return Boolean(row);
}

/**
 * Story 2.5: whether a workspace exists, and whether it is suspended, read from the same row `workspaceMiddleware` and
 * `requireNotSuspended` use (`mw_workspaces`). Null when there is no such workspace (never created, or deleted). For a
 * brick that acts on a workspace named in a request rather than the caller's own (a transfer's destination, an import),
 * without depending on the multi-workspace brick.
 *
 * The registry is an optional dependency: a host without the multi-workspace brick (its own workspace guard, no
 * `mw_workspaces` table) gets `{ suspended: false, checked: false }` for every id, and the caller falls back to its own
 * evidence (credit-wallet: whether the workspace has a wallet).
 */
export async function findWorkspaceState(db: D1Like, workspaceId: string): Promise<WorkspaceState | null> {
  if (!(await hasWorkspaceRegistry(db))) return { suspended: false, reason: null, deleting: false, checked: false };
  const row = await systemScope(db, "workspace state check")
    .raw("SELECT suspended, suspended_reason FROM mw_workspaces WHERE id = ?", [workspaceId])
    .first<{ suspended: number; suspended_reason: string | null }>();
  if (!row) return null;
  return {
    suspended: Boolean(row.suspended),
    reason: row.suspended ? row.suspended_reason : null,
    deleting: row.suspended_reason === DELETING_REASON,
    checked: true,
  };
}

/** `suspended_reason` while the workspace delete (story 1.10) is fenced in. */
export const DELETING_REASON = "deleting";
/** Story 2.6: `suspended_reason` of an operator suspension. */
export const OPERATOR_SUSPENSION_REASON = "operator";

/** Story 2.6: the outcome of `setWorkspaceSuspended`. */
export type SetWorkspaceSuspendedResult =
  /** `changed: false`: already in the asked state by an operator (a no-op; the alongside statements wrote nothing). */
  | { ok: true; changed: boolean; before: { suspended: boolean; reason: string | null } }
  /**
   * `no_registry`: the database has no `mw_workspaces` (a host with its own guard). `not_found`: no such workspace (or
   * it went before the batch ran). `deleting`: a workspace delete is in progress. `other_suspension`: suspended for a
   * reason other than an operator's (any other reason, or none), which an operator neither overwrites nor lifts.
   * Nothing was written.
   */
  | { ok: false; reason: "no_registry" | "not_found" | "deleting" | "other_suspension" };

/**
 * Story 2.6: an operator suspension of a workspace, on `mw_workspaces.suspended`, the flag the assembled app's
 * suspension check (`requireNotSuspended`, story 1.10) enforces. It is the only write any brick other than
 * multi-workspace makes to the registry.
 *
 * - Suspend: a workspace that is not suspended gets `suspended = 1, suspended_reason = "operator"`. One already
 *   suspended by an operator is a no-op. One suspended for any other reason (or none) is `other_suspension`, so an
 *   operator never takes over (and later lifts) someone else's suspension. The workspace delete route (story 1.10) only
 *   retries its own `"deleting"` fence, so an operator suspension also stops the owner from deleting the workspace.
 * - Unsuspend: clears only an operator suspension. Not suspended is a no-op; any other reason is `other_suspension`.
 * - A workspace being deleted (`"deleting"`) is refused both ways.
 *
 * `alongside` takes audit statements made by `auditStatement` with `afterChange`, for this workspace (checked at run
 * time; anything else throws), or a function that builds them from the state this call read (pass one, so the audit
 * row's "before" is the state the update acted on). They run in the same D1 batch as the update, under the rule the update
 * repeats in its WHERE, so an audit row commits only if the update changed the row. The outcome (`changed`) is read
 * back, never taken from a change count, so a registry that is a view over an app's own table (story 2.8) reports it
 * correctly.
 */
export async function setWorkspaceSuspended(
  db: D1Like,
  workspaceId: string,
  suspended: boolean,
  alongside: readonly AuditStatement[] | ((before: { suspended: boolean; reason: string | null }) => readonly AuditStatement[]) = [],
): Promise<SetWorkspaceSuspendedResult> {
  if (typeof suspended !== "boolean") throw new TypeError("suspended must be a boolean");
  if (typeof workspaceId !== "string" || workspaceId.length === 0 || workspaceId.length > 200) {
    throw new RangeError("workspaceId must be 1 to 200 characters");
  }
  if (typeof alongside !== "function") auditStatementsOnly(alongside, workspaceId); // a bad list throws before any read
  if (!(await hasWorkspaceRegistry(db))) return { ok: false, reason: "no_registry" };
  const state = await findWorkspaceState(db, workspaceId);
  if (!state) return { ok: false, reason: "not_found" };
  const before = { suspended: state.suspended, reason: state.reason };
  if (state.deleting) return { ok: false, reason: "deleting" };
  if (state.suspended && state.reason !== OPERATOR_SUSPENSION_REASON) return { ok: false, reason: "other_suspension" };
  if (state.suspended === suspended) return { ok: true, changed: false, before };
  // Built from the state read here, the one the guarded update below acts on, so the audit "before" matches it.
  const made: readonly AuditStatement[] = (typeof alongside === "function" ? alongside(before) : alongside) ?? [];
  auditStatementsOnly(made, workspaceId);
  // The registry is a global table (its id is the workspace id), so the statements are written out here, bound by id.
  // The rule the update repeats in its WHERE, as a condition of its own: the audit rows run first in the batch (one
  // transaction) under that same condition, so they are written exactly when the update applies. Story 2.8: not after
  // it under `changes() > 0`, because a registry that is a view (docs/adopting-existing-tables.md) reports no changes.
  const guard = suspended
    ? { sql: "EXISTS (SELECT 1 FROM mw_workspaces WHERE id = ? AND suspended = 0)", params: [workspaceId] }
    : {
        sql: "EXISTS (SELECT 1 FROM mw_workspaces WHERE id = ? AND suspended = 1 AND suspended_reason = ?)",
        params: [workspaceId, OPERATOR_SUSPENSION_REASON],
      };
  const update = suspended
    ? db.prepare("UPDATE mw_workspaces SET suspended = 1, suspended_reason = ? WHERE id = ? AND suspended = 0").bind(OPERATOR_SUSPENSION_REASON, workspaceId)
    : db
        .prepare("UPDATE mw_workspaces SET suspended = 0, suspended_reason = NULL WHERE id = ? AND suspended = 1 AND suspended_reason = ?")
        .bind(workspaceId, OPERATOR_SUSPENSION_REASON);
  await db.batch([...made.map((entry) => auditStatementWhen(db, entry, guard)), update]);
  // Story 2.8: the outcome is read back, never taken from a change count (a view reports none in plain SQLite, and the
  // trigger's own writes in D1). With audit rows, the first one exists exactly when the update applied; without, the
  // row is in the asked state now.
  const now = await findWorkspaceState(db, workspaceId);
  const first = made[0];
  const applied = first
    ? Boolean(await db.prepare("SELECT 1 AS present FROM audit_events WHERE id = ?").bind(first.id).first<{ present: number }>())
    : now !== null && now.suspended === suspended && (!suspended || now.reason === OPERATOR_SUSPENSION_REASON);
  if (applied) return { ok: true, changed: true, before };
  // Changed by someone else between the read and the batch; nothing of ours (no audit row either) was written.
  if (!now) return { ok: false, reason: "not_found" };
  if (now.deleting) return { ok: false, reason: "deleting" };
  if (now.suspended === suspended && (!now.suspended || now.reason === OPERATOR_SUSPENSION_REASON)) return { ok: true, changed: false, before };
  return { ok: false, reason: "other_suspension" };
}

/** Story 2.6: one workspace as the registry stores it, for operator tools. Never any of the workspace's own data. */
export interface WorkspaceRecord {
  id: string;
  name: string;
  ownerId: string;
  suspended: boolean;
  createdAt: string;
}

/** The most workspaces `listWorkspaces` returns in one page. */
export const MAX_WORKSPACE_PAGE = 100;

interface WorkspaceRow {
  id: string;
  name: string;
  owner_id: string;
  suspended: number;
  created_at: string;
}

const toRecord = (row: WorkspaceRow): WorkspaceRecord => ({
  id: row.id,
  name: row.name,
  ownerId: row.owner_id,
  suspended: Boolean(row.suspended),
  createdAt: row.created_at,
});

/**
 * Story 2.6: one page of the workspace registry in id order, after `after` (exclusive), at most `limit` rows (1 to
 * MAX_WORKSPACE_PAGE, default 50). Null when the database has no registry.
 */
export async function listWorkspaces(
  db: D1Like,
  options: { limit?: number; after?: string } = {},
): Promise<{ workspaces: WorkspaceRecord[]; next: string | null } | null> {
  if (!(await hasWorkspaceRegistry(db))) return null;
  const limit = Math.min(MAX_WORKSPACE_PAGE, Math.max(1, Math.floor(options.limit ?? 50)));
  const rows = (
    await systemScope(db, "operator workspace listing")
      .raw("SELECT id, name, owner_id, suspended, created_at FROM mw_workspaces WHERE id > ? ORDER BY id LIMIT ?", [options.after ?? "", limit + 1])
      .all<WorkspaceRow>()
  ).results;
  const page = rows.slice(0, limit).map(toRecord);
  return { workspaces: page, next: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null };
}

/** Story 2.6: one workspace's registry row, or null when it does not exist or there is no registry. */
export async function findWorkspaceRecord(db: D1Like, workspaceId: string): Promise<WorkspaceRecord | null> {
  if (!(await hasWorkspaceRegistry(db))) return null;
  const row = await systemScope(db, "operator workspace lookup")
    .raw("SELECT id, name, owner_id, suspended, created_at FROM mw_workspaces WHERE id = ?", [workspaceId])
    .first<WorkspaceRow>();
  return row ? toRecord(row) : null;
}
