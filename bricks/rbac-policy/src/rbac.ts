import { madeDuringMembershipSql, scoped, type D1Like } from "@tangebricks/sdk";

export interface Permission {
  resource: string;
  action: string;
}

export interface RoleRecord {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  is_system: number;
  permissions?: Permission[];
  created_at: string;
}

/** SQL: the assignment `a` is of someone who is a member now, with the membership `m`. */
const OF_A_MEMBER = "m.workspace_id = a.workspace_id AND m.user_id = a.user_id";

/**
 * SQL: the assignment `a` was made during the membership `m`: its `member_since` is that membership's `joined_at`, or, for an
 * assignment older than migration 0003, it was made at or after it. `otherwise` decides where these times are not SQLite's own
 * text or are missing, which only an app's own view gives. Compared as text, the form `member_since` is stored in.
 */
const assignedDuringMembership = (otherwise: string): string =>
  `COALESCE(a.member_since = CAST(m.joined_at AS TEXT), julianday(a.assigned_at) >= julianday(m.joined_at), ${otherwise})`;

/** Such times grant no brick permission. */
const FOR_BRICKS = assignedDuringMembership("0");
/** An app's own checks read Unix times too, and count the role where memberships cannot be told apart. */
const FOR_THE_APP = assignedDuringMembership(madeDuringMembershipSql("a.assigned_at", "m.joined_at"));

const says = (error: unknown, what: RegExp): boolean => what.test(error instanceof Error ? error.message : String(error));
/** An app without multi-workspace, or one whose own view gives no `joined_at`. */
const noMembers = (error: unknown): boolean => says(error, /no such table: (main\.)?mw_members\b/i);
const noJoinedAt = (error: unknown): boolean => says(error, /no such column: (m\.)?joined_at\b/i);

export class RbacService {
  private readonly db: D1Like;

  constructor(db: D1Like) {
    this.db = db;
  }

  /**
   * Creates a role and its associated permissions within a workspace. The role row and its permissions are written in
   * one batch, so a role is never stored without its permissions. With `idempotencyKey` the row carries the key, and a
   * second insert with the same key in the same workspace fails on the unique index (see `createRoleOnce`).
   */
  async createRole(
    workspaceId: string,
    name: string,
    permissions: Permission[] = [],
    description?: string,
    isSystem = false,
    idempotencyKey?: string,
  ): Promise<{ ok: true; role: RoleRecord } | { ok: false; error: string; code: number; duplicateKey?: boolean }> {
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 64) {
      return { ok: false, error: "Role name must be between 1 and 64 characters", code: 400 };
    }

    const roleId = `role_${crypto.randomUUID().replace(/-/g, "")}`;

    try {
      const statements = [
        this.db
          .prepare("INSERT INTO rbac_roles (id, workspace_id, name, description, is_system, idempotency_key) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(roleId, workspaceId, trimmedName, description?.trim() || null, isSystem ? 1 : 0, idempotencyKey ?? null),
        ...permissions.map((p) =>
          this.db
            .prepare("INSERT OR IGNORE INTO rbac_permissions (role_id, resource, action) VALUES (?, ?, ?)")
            .bind(roleId, p.resource.toLowerCase().trim(), p.action.toLowerCase().trim()),
        ),
      ];
      await this.db.batch(statements);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (idempotencyKey && /UNIQUE constraint failed: rbac_roles\.workspace_id, rbac_roles\.idempotency_key/.test(msg)) {
        return { ok: false, error: "Idempotency-Key already used", code: 409, duplicateKey: true };
      }
      // The DB error text stays in the log; the response body never carries it.
      console.error("rbac-policy: createRole failed", err);
      return { ok: false, error: "Failed to create role", code: 500 };
    }

    return {
      ok: true,
      role: {
        id: roleId,
        workspace_id: workspaceId,
        name: trimmedName,
        description: description?.trim() || null,
        is_system: isSystem ? 1 : 0,
        permissions,
        created_at: new Date().toISOString(),
      },
    };
  }

  /**
   * Creates a role once per `(workspaceId, idempotencyKey)`. A retry with the same name, description and permissions
   * returns the stored role (`replayed`) and stores nothing; the same key with a different role is `key_reused` and
   * stores nothing. Racing calls with one key store one role: the unique index from migration 0002 refuses every insert
   * but the first, and the losers read the winner's role.
   */
  async createRoleOnce(
    workspaceId: string,
    name: string,
    permissions: Permission[],
    description: string | undefined,
    idempotencyKey: string,
  ): Promise<{ status: "created" | "replayed" | "key_reused"; role: RoleRecord } | { status: "failed"; error: string; code: number }> {
    const settle = async (): Promise<{ status: "replayed" | "key_reused"; role: RoleRecord } | null> => {
      const row = await scoped(this.db, workspaceId).first<RoleRecord>("rbac_roles", "idempotency_key = ?", [idempotencyKey]);
      if (!row) return null;
      const stored = (await this.getRolePermissions(workspaceId, row.id)) ?? [];
      const key = (p: Permission) => `${p.resource.toLowerCase().trim()}:${p.action.toLowerCase().trim()}`;
      const storedKeys = [...new Set(stored.map(key))].sort().join(",");
      const askedKeys = [...new Set(permissions.map(key))].sort().join(",");
      const same = row.name === name.trim() && row.description === (description?.trim() || null) && storedKeys === askedKeys;
      const { idempotency_key: _key, ...role } = row as RoleRecord & { idempotency_key?: string };
      return { status: same ? "replayed" : "key_reused", role: { ...role, permissions: stored } };
    };

    const existing = await settle();
    if (existing) return existing;
    const result = await this.createRole(workspaceId, name, permissions, description, false, idempotencyKey);
    if (result.ok) return { status: "created", role: result.role };
    if (result.duplicateKey) {
      const winner = await settle();
      if (winner) return winner;
    }
    return { status: "failed", error: result.error, code: result.code };
  }

  /**
   * Retrieves all roles in a workspace along with their permissions.
   */
  async getRoles(workspaceId: string): Promise<RoleRecord[]> {
    interface RoleRow {
      id: string;
      workspace_id: string;
      name: string;
      description: string | null;
      is_system: number;
      created_at: string;
    }

    const roles = await scoped(this.db, workspaceId).select<RoleRow>("rbac_roles", undefined, [], { orderBy: "created_at ASC" });

    if (roles.length === 0) {
      return [];
    }

    const placeholders = roles.map(() => "?").join(",");
    const permRows = (
      await this.db
        .prepare(
          `
      SELECT role_id, resource, action
      FROM rbac_permissions
      WHERE role_id IN (${placeholders})
    `,
        )
        .bind(...roles.map((r) => r.id))
        .all<{ role_id: string; resource: string; action: string }>()
    ).results;

    const permsByRole = new Map<string, Permission[]>();
    for (const p of permRows) {
      if (!permsByRole.has(p.role_id)) {
        permsByRole.set(p.role_id, []);
      }
      permsByRole.get(p.role_id)!.push({ resource: p.resource, action: p.action });
    }

    // The idempotency key (migration 0002) is the creating client's own token; it is not part of the role.
    return roles.map(({ idempotency_key: _key, ...r }: RoleRow & { idempotency_key?: string | null }) => ({
      ...r,
      permissions: permsByRole.get(r.id) || [],
    }));
  }

  /**
   * Assigns a role to a user within a workspace. Idempotent: assigning a role the user already holds changes nothing.
   */
  async assignRole(workspaceId: string, userId: string, roleId: string): Promise<boolean> {
    const role = await scoped(this.db, workspaceId).first("rbac_roles", "id = ?", [roleId]);
    if (!role) return false;

    // INSERT OR IGNORE on the (workspace_id, user_id, role_id) primary key: assigning twice, or two racing assigns,
    // store one row and both succeed. A check-then-insert let the second of two racing assigns fail with a 500.
    // Story 3.4: the assignment records the membership it was made in (`member_since`, the member's joined_at), and
    // assigning again refreshes it, so re-assigning after the user left and came back restores the role.
    // Without `mw_members` or its `joined_at` there is nothing to record; `getUserPermissions` counts such an assignment too.
    const store = (memberSince: string, values: string[]) =>
      this.db
        .prepare(
          `INSERT INTO rbac_role_assignments (workspace_id, user_id, role_id, member_since) VALUES (?, ?, ?, ${memberSince}) ` +
            "ON CONFLICT (workspace_id, user_id, role_id) DO UPDATE SET member_since = excluded.member_since, assigned_at = datetime('now') " +
            "WHERE rbac_role_assignments.member_since IS NOT excluded.member_since",
        )
        .bind(workspaceId, userId, roleId, ...values)
        .run();
    try {
      await store("(SELECT joined_at FROM mw_members WHERE workspace_id = ? AND user_id = ?)", [workspaceId, userId]);
    } catch (error) {
      if (!noMembers(error) && !noJoinedAt(error)) throw error;
      await store("NULL", []);
    }

    return true;
  }

  /**
   * Revokes a role from a user within a workspace.
   */
  async revokeRole(workspaceId: string, userId: string, roleId: string): Promise<boolean> {
    const res = await scoped(this.db, workspaceId).delete("rbac_role_assignments", "user_id = ? AND role_id = ?", [userId, roleId]);
    return res.meta.changes > 0;
  }

  /**
   * The "resource:action" permissions the user's custom roles give in the workspace now, for an app's own checks (`can`,
   * `requirePermission`, `missingGrants`). The same rule as `memberGrants`, except where the app's own tables cannot tell
   * memberships apart: with no readable `joined_at` a role counts while the user is a member, and in an app without
   * `mw_members` every assigned role counts.
   */
  async getUserPermissions(workspaceId: string, userId: string): Promise<Set<string>> {
    try {
      return await this.grants(workspaceId, userId, `${OF_A_MEMBER} AND ${FOR_THE_APP}`);
    } catch (error) {
      if (noJoinedAt(error)) return this.grants(workspaceId, userId, OF_A_MEMBER);
      if (noMembers(error)) return this.grants(workspaceId, userId, "");
      throw error;
    }
  }

  /**
   * Story 3.4: the "resource:action" grants of the user's roles in the workspace that count for brick permissions: only
   * while the user is a member (multi-workspace's `mw_members`), and only from assignments made during the current
   * membership. Removing a member and inviting them again therefore drops every grant they had. Rejects in an app without
   * `mw_members` or its `joined_at`.
   */
  async memberGrants(workspaceId: string, userId: string): Promise<Set<string>> {
    return this.grants(workspaceId, userId, `${OF_A_MEMBER} AND ${FOR_BRICKS}`);
  }

  /**
   * `memberGrants` of everyone in the workspace for one brick's resource (`<brick>/<resource>`), by user id, in one query. Who
   * holds none is not in it. A resource with a letter that is not ASCII is read too: SQLite does not fold its case, so the
   * caller compares.
   */
  async memberGrantsOn(workspaceId: string, resource: string): Promise<Map<string, Set<string>>> {
    const rows = (
      await this.db
        .prepare(
          "SELECT DISTINCT a.user_id AS user_id, p.resource AS resource, p.action AS action FROM rbac_role_assignments a " +
            "JOIN rbac_roles r ON r.id = a.role_id AND r.workspace_id = a.workspace_id " +
            "JOIN rbac_permissions p ON p.role_id = a.role_id JOIN mw_members m " +
            `WHERE a.workspace_id = ? AND m.workspace_id = ? AND (p.resource = ? COLLATE NOCASE OR p.resource GLOB '*[^ -~]*') AND ${OF_A_MEMBER} AND ${FOR_BRICKS}`,
        )
        .bind(workspaceId, workspaceId, resource)
        .all<{ user_id: string; resource: string; action: string }>()
    ).results;
    const held = new Map<string, Set<string>>();
    for (const r of rows) held.set(r.user_id, (held.get(r.user_id) ?? new Set()).add(`${r.resource}:${r.action}`.toLowerCase()));
    return held;
  }

  /** The grants of the user's roles whose assignment (`a`) passes `rule`, one of this module's own SQL conditions. */
  private async grants(workspaceId: string, userId: string, rule: string): Promise<Set<string>> {
    const rows = (
      await this.db
        .prepare(
          "SELECT DISTINCT p.resource AS resource, p.action AS action FROM rbac_role_assignments a " +
            "JOIN rbac_roles r ON r.id = a.role_id AND r.workspace_id = a.workspace_id " +
            `JOIN rbac_permissions p ON p.role_id = a.role_id ${rule && "JOIN mw_members m "}` +
            `WHERE a.workspace_id = ? AND a.user_id = ? ${rule && `AND ${rule}`}`,
        )
        .bind(workspaceId, userId)
        .all<{ resource: string; action: string }>()
    ).results;
    return new Set(rows.map((r) => `${r.resource}:${r.action}`.toLowerCase()));
  }

  /**
   * The permissions of one role in a workspace, or null when the role does not exist in that workspace.
   */
  async getRolePermissions(workspaceId: string, roleId: string): Promise<Permission[] | null> {
    const role = await scoped(this.db, workspaceId).first("rbac_roles", "id = ?", [roleId]);
    if (!role) return null;
    const rows = (await this.db.prepare("SELECT resource, action FROM rbac_permissions WHERE role_id = ?").bind(roleId).all<Permission>()).results;
    return rows.map((r) => ({ resource: r.resource.toLowerCase(), action: r.action.toLowerCase() }));
  }

  /**
   * The permissions in `permissions` the user does not hold in the workspace, as "resource:action" strings (empty when
   * the user holds them all). "Holds" means `can` is true for that literal pair, so a wildcard such as `*:read` is
   * held only through `*:read` or `*:*`, and `docs:*` only through `docs:*` or `*:*`. The workspace-owner shortcut is
   * the caller's concern, as in `requirePermission`.
   */
  async missingGrants(workspaceId: string, userId: string, permissions: Permission[]): Promise<string[]> {
    if (permissions.length === 0) return [];
    const held = await this.getUserPermissions(workspaceId, userId);
    const missing: string[] = [];
    for (const p of permissions) {
      const resource = p.resource.toLowerCase().trim();
      const action = p.action.toLowerCase().trim();
      const key = `${resource}:${action}`;
      if (!RbacService.covers(held, resource, action) && !missing.includes(key)) missing.push(key);
    }
    return missing;
  }

  /** Whether a set of held "resource:action" permissions covers one (already normalised) resource and action. */
  private static covers(permissions: Set<string>, resource: string, action: string): boolean {
    return permissions.has("*:*") || permissions.has(`${resource}:*`) || permissions.has(`*:${action}`) || permissions.has(`${resource}:${action}`);
  }

  /**
   * Dynamic authorization check: checks whether a user has permission to perform an action on a resource, through a custom
   * role that counts now (`getUserPermissions`).
   * Supports:
   * - Exact match: "documents:read"
   * - Action wildcard: "documents:*" (allows any action on documents)
   * - Resource wildcard: "*:read" (allows read on any resource)
   * - Superadmin wildcard: "*:*" (allows all actions on all resources)
   */
  async can(workspaceId: string, userId: string, resourceRaw: string, actionRaw: string): Promise<boolean> {
    const resource = resourceRaw.toLowerCase().trim();
    const action = actionRaw.toLowerCase().trim();
    const permissions = await this.getUserPermissions(workspaceId, userId);
    return RbacService.covers(permissions, resource, action);
  }
}
