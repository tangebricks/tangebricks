import type { MiddlewareHandler } from "hono";
import { PERMISSION_RESOLVER_VAR, isApiKeyRequest, isDelegable } from "@tangebricks/sdk";
import type { D1Like, PermissionResolver, RequestContext } from "@tangebricks/sdk";
import { RbacService } from "./rbac.ts";

export interface RbacContext {
  can: (resource: string, action: string) => Promise<boolean>;
}

export interface RbacEnv {
  Bindings: { DB: D1Like };
  Variables: {
    user?: { uid: string; email?: string };
    workspace?: { id: string; role?: string; suspended?: boolean };
    rbac?: RbacContext;
    ctx?: RequestContext;
    permissionResolver?: PermissionResolver;
  };
}

/** One brick permission, asked for one caller (the shape of the sdk's resolver query this brick needs). */
export interface BrickPermissionQuestion {
  ctx: RequestContext;
  /** The brick that declared the permission. */
  brick: string;
  resource: string;
  action: string;
  defaultRoles: readonly string[];
  /** As declared (`delegable: false`); an owner-only permission is never delegable whatever this says. */
  delegable?: boolean;
  /** The request was authenticated by an API key. */
  apiKey?: boolean;
}

/** The grant that carries one brick permission: resource `<brick>/<resource>`, action `<action>`, exactly. */
export function brickGrant(brick: string, resource: string, action: string): string {
  return `${brick}/${resource}:${action}`.toLowerCase();
}

/**
 * Story 3.4: the one decision for a brick permission, used by the resolver every brick's `requirePermission` asks and
 * by `GET /policies/check`. Allowed when:
 * - the caller's workspace role is one of the permission's declared default roles; or
 * - the permission is delegable (not owner-only, not declared `delegable: false`), the request was not made with an API
 *   key, and a custom role assigned to the caller grants exactly `<brick>/<resource>:<action>`. Wildcard grants
 *   (`*:*`, `x:*`, `*:x`) never cover a brick permission; they keep working for a builder's own `requirePermission`.
 *   An assignment counts only while the user is a member, and only if it was made during the current membership
 *   (`RbacService.memberGrants`).
 * `grants` reads the caller's grants (once per request, when the resolver caches it). A read that fails rejects.
 */
export async function decideBrickPermission(
  db: D1Like,
  q: BrickPermissionQuestion,
  grants: () => Promise<Set<string>> = () => new RbacService(db).memberGrants(q.ctx.workspaceId, q.ctx.userId),
): Promise<boolean> {
  if (q.defaultRoles.includes(q.ctx.role)) return true;
  if (q.delegable === false || !isDelegable({ defaultRoles: q.defaultRoles })) return false;
  if (q.apiKey) return false;
  return (await grants()).has(brickGrant(q.brick, q.resource, q.action));
}

/**
 * Story 3.4: the permission resolver this brick provides (the `permission-resolver` capability), for one request. It
 * decides with `decideBrickPermission`. The caller's grants are read once per request and kept for that request only.
 * A database error rejects, and `requirePermission` then refuses with 503: never allowed.
 */
export function createPermissionResolver(db: D1Like, options: { apiKey?: boolean } = {}): PermissionResolver {
  const held = new Map<string, Promise<Set<string>>>();
  return ({ ctx, brick, resource, action, defaultRoles, delegable }) =>
    decideBrickPermission(db, { ctx, brick, resource, action, defaultRoles, delegable, apiKey: options.apiKey === true }, () => {
      const key = JSON.stringify([ctx.workspaceId, ctx.userId]);
      let grants = held.get(key);
      if (!grants) {
        grants = new RbacService(db).memberGrants(ctx.workspaceId, ctx.userId);
        held.set(key, grants);
      }
      return grants;
    });
}

/**
 * Story 14.11: the `permission-resolver` capability's export, for code that runs outside a request (a schedule). It decides
 * with `decideBrickPermission` too. A schedule asks about many people at once, so a workspace's grants on a resource are read in one
 * query (`memberGrantsOn`) and kept by this resolver: make a new one for each run.
 */
export function permissionResolverFor(db: D1Like): PermissionResolver {
  const held = new Map<string, Promise<Map<string, Set<string>>>>();
  return ({ ctx, brick, resource, action, defaultRoles, delegable }) =>
    decideBrickPermission(db, { ctx, brick, resource, action, defaultRoles, delegable }, async () => {
      const key = JSON.stringify([ctx.workspaceId, brick, resource]);
      const grants = held.get(key) ?? new RbacService(db).memberGrantsOn(ctx.workspaceId, `${brick}/${resource}`);
      held.set(key, grants);
      return (await grants).get(ctx.userId) ?? new Set();
    });
}

/**
 * Story 3.4: sets the request's permission resolver (sdk `PERMISSION_RESOLVER_VAR`). The assembler mounts it on every API
 * route of an app that includes this brick (`worker.permissionResolver`). It reads nothing until a route asks.
 */
export const permissionResolverMiddleware: MiddlewareHandler<RbacEnv> = async (c, next) => {
  c.set(PERMISSION_RESOLVER_VAR, createPermissionResolver(c.env.DB, { apiKey: isApiKeyRequest(c) }));
  await next();
};

/**
 * Attaches the RBAC context to the Hono request, providing `c.get("rbac").can(...)`.
 */
export const rbacMiddleware: MiddlewareHandler<RbacEnv> = async (c, next) => {
  const user = c.get("user");
  const workspace = c.get("workspace");

  // Story 3.4: this brick's own routes ask the resolver too, also when they are mounted without the assembler.
  if (!c.get(PERMISSION_RESOLVER_VAR)) c.set(PERMISSION_RESOLVER_VAR, createPermissionResolver(c.env.DB, { apiKey: isApiKeyRequest(c) }));
  if (user && workspace) {
    const rbac = new RbacService(c.env.DB);
    c.set("rbac", {
      can: (resource: string, action: string) => rbac.can(workspace.id, user.uid, resource, action),
    });
  }

  await next();
};

/**
 * Guards a builder's own route: requires that the authenticated caller has the specified permission in the active
 * workspace. Refuses with 401 `UNAUTHORIZED`, 400 `MISSING_WORKSPACE_CONTEXT` or 403 `{ error: { code:
 * "PERMISSION_DENIED", message }, required: "resource:action" }`. Unchanged by story 3.4: the owner always passes, and
 * wildcard grants count. Bricks' own permissions go through the sdk's `requirePermission` instead.
 */
export function requirePermission(resource: string, action: string): MiddlewareHandler<RbacEnv> {
  return async (c, next) => {
    const user = c.get("user");
    const workspace = c.get("workspace");

    if (!user) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Unauthorized" } }, 401);
    }
    if (!workspace) {
      return c.json({ error: { code: "MISSING_WORKSPACE_CONTEXT", message: "Missing workspace context" } }, 400);
    }

    // Owner role shortcut: workspace owner always has all permissions
    if (workspace.role === "owner") {
      return next();
    }

    const rbac = new RbacService(c.env.DB);
    const allowed = await rbac.can(workspace.id, user.uid, resource, action);
    if (!allowed) {
      return c.json(
        {
          error: { code: "PERMISSION_DENIED", message: "Permission denied" },
          required: `${resource}:${action}`,
        },
        403,
      );
    }

    await next();
  };
}
