// Story 3.4: without rbac-policy (no permission resolver on the request), every mutating route of the production bricks
// allows exactly the workspace roles it allowed before the permission check existed. The routes come from the
// route-permission gate itself (scripts/lib/route-permissions-core.ts, reading the bricks' sources and manifests), and
// each must have a pin below, or the test fails. A pin types out today's rule by hand (it is not read from the brick)
// and is compared with the declared `defaultRoles`; then every role, an API-key caller of each key role, a caller with no
// session and a signed-in caller without a verified workspace context are each sent to the route. Story 3.9 pins the
// permissioned read routes (which the gate, listing mutating routes, does not see) by hand at the end.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import {
  API_KEY_AUTHENTICATION,
  AUTHENTICATED_BY_VAR,
  PERMISSION_RESOLVER_VAR,
  SECOND_FACTOR_VAR,
  applyMigration,
  entityDdl,
  parseEntities,
} from "@tangebricks/sdk";
import type { D1Like, PermissionTable } from "@tangebricks/sdk";
import { checkBrick } from "../scripts/lib/route-permissions-core.ts";
import type { BrickInput, MutatingRoute } from "../scripts/lib/route-permissions-core.ts";
import { createAuditRoutes } from "../bricks/audit-trail/src/index.ts";
import { createEntityRoutes } from "../bricks/dynamic-entities/src/index.ts";
import { createTrafficArmorRoutes } from "../bricks/edge-traffic-armor/src/index.ts";
import { createNotificationRoutes } from "../bricks/in-app-notifications/src/index.ts";
import { createMeteringRoutes } from "../bricks/metered-usage/src/index.ts";
import { createWorkspaceRoutes } from "../bricks/multi-workspace/src/index.ts";
import { createApiKeyRoutes } from "../bricks/public-api-keys/src/index.ts";
import { createPermissionResolver, createRbacRoutes } from "../bricks/rbac-policy/src/index.ts";
import { createPlanRoutes } from "../bricks/subscription-plans/src/index.ts";

const db = env.DB as unknown as D1Like;
const sql = import.meta.glob(
  "../bricks/{multi-workspace,rbac-policy,subscription-plans,metered-usage,public-api-keys,edge-traffic-armor,in-app-notifications,audit-trail}/migrations/*.sql",
  { query: "?raw", import: "default", eager: true },
) as Record<string, string>;
const sources = import.meta.glob("../bricks/*/src/**/*.{ts,tsx,js}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const manifests = import.meta.glob("../bricks/*/brick.manifest.json", { import: "default", eager: true }) as Record<string, ManifestShape>;
const tables = import.meta.glob("../bricks/*/src/permissions.ts", { eager: true }) as Record<string, Record<string, PermissionTable>>;

interface ManifestShape {
  id: string;
  ui?: { maturity?: string };
  permissions?: BrickInput["permissions"];
  permissionExempt?: BrickInput["exempt"];
  permissionHelpers?: BrickInput["helpers"];
}

/** The gate's view of every production brick: its id, its table and its mutating routes. */
function productionRoutes(): Array<{ brick: string; table?: PermissionTable; route: MutatingRoute }> {
  const out: Array<{ brick: string; table?: PermissionTable; route: MutatingRoute }> = [];
  for (const [path, m] of Object.entries(manifests)) {
    if (m.ui?.maturity !== "production") continue;
    const dir = path.slice(0, -"brick.manifest.json".length);
    const table = Object.values(tables[`${dir}src/permissions.ts`] ?? {})[0];
    const input: BrickInput = {
      id: m.id,
      production: true,
      files: Object.entries(sources)
        .filter(([p]) => p.startsWith(`${dir}src/`))
        .map(([p, text]) => ({ path: p.replace(/^\.\.\//, ""), text })),
      permissions: m.permissions ?? [],
      exempt: m.permissionExempt ?? [],
      helpers: m.permissionHelpers ?? [],
      ...(table ? { codePermissions: table as unknown as NonNullable<BrickInput["codePermissions"]> } : {}),
    };
    const { routes, problems } = checkBrick(input);
    expect(problems, m.id).toEqual([]);
    for (const route of routes) out.push({ brick: m.id, ...(table ? { table } : {}), route });
  }
  return out;
}

const WS = "ws_pin";
const ROLES = ["owner", "admin", "member"] as const;
type Role = (typeof ROLES)[number];
const USER: Record<Role, string> = { owner: "u_owner", admin: "u_admin", member: "u_member" };
const ENTITIES = [{ name: "pins", fields: [{ name: "title", type: "text", required: true }] }];

async function reset(): Promise<void> {
  for (let pass = 0; pass < 3; pass++) {
    const { results } = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
      .all<{ name: string }>();
    if (results.length === 0) break;
    for (const r of results)
      await db
        .prepare(`DROP TABLE IF EXISTS "${r.name}"`)
        .run()
        .catch(() => undefined);
  }
  const rank = (f: string) => (f.includes("/multi-workspace/") ? 0 : 1);
  for (const f of Object.keys(sql).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) await applyMigration(db, sql[f]!);
  const parsed = parseEntities(ENTITIES);
  if (parsed.ok) for (const e of parsed.entities) await applyMigration(db, entityDdl(e));
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Pinned', ?)").bind(WS, USER.owner).run();
  for (const [role, uid] of [...Object.entries(USER), ["member", "u_target"]] as Array<[string, string]>) {
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(WS, uid, role).run();
  }
  await db.prepare("INSERT INTO mw_invites (token, workspace_id, role, created_by) VALUES ('inv_pinned', ?, 'member', ?)").bind(WS, USER.owner).run();
  await db.prepare("INSERT INTO rbac_roles (id, workspace_id, name) VALUES ('role_pin', ?, 'Pinned')").bind(WS).run();
}

/**
 * Stands in for the identity and workspace middleware. Headers: `x-test-user` and `x-test-role` (who), `x-session: none`
 * (no session at all), `x-no-ctx: 1` (signed in, no verified workspace context), `x-api-key: 1` (an API key's identity).
 */
function appOf(mount: (app: Hono) => void): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (c.req.header("x-session") !== "none") {
      const uid = c.req.header("x-test-user") ?? USER.member;
      const role = c.req.header("x-test-role") ?? "member";
      c.set("user" as never, { id: uid, uid, email: `${uid}@pin.test` } as never);
      c.set(SECOND_FACTOR_VAR as never, { userId: uid, enabled: async () => true, provenRecently: async () => true } as never);
      if (c.req.header("x-no-ctx") !== "1") {
        c.set("workspace" as never, { id: WS, role, suspended: false } as never);
        c.set("ctx" as never, Object.freeze({ userId: uid, workspaceId: WS, role }) as never);
      }
      if (c.req.header("x-api-key") === "1") c.set(AUTHENTICATED_BY_VAR as never, API_KEY_AUTHENTICATION as never);
    }
    await next();
  });
  mount(app);
  return app;
}

const OWNER_ADMIN = ["owner", "admin"] as const;
const EVERYONE = ["owner", "admin", "member"] as const;

interface Pin {
  /** The request path. */
  path: string;
  body?: unknown;
  permission: string;
  /** Today's rule, typed out. */
  allowed: readonly Role[];
  /** What an API-key caller gets: the role defaults, or the route refuses keys outright. */
  apiKey: "defaults" | "API_KEY_FORBIDDEN";
  /** Status with no session at all, and signed in without a verified workspace context. */
  noSession: number;
  noCtx: number;
  app: () => Hono;
}

const plan = () => appOf((app) => app.route("/", createPlanRoutes()));
const keys = () => appOf((app) => app.route("/", createApiKeyRoutes()));
const armor = () => appOf((app) => app.route("/", createTrafficArmorRoutes()));
const workspaces = () => appOf((app) => app.route("/", createWorkspaceRoutes()));
const rbac = () => appOf((app) => app.route("/", createRbacRoutes()));

/** One pin per route, keyed `<brick> <METHOD> <path as written>`, as the gate reports it. */
const PINS: Record<string, Pin | "exempt"> = {
  "subscription-plans POST /subscriptions/change": {
    path: "/subscriptions/change",
    body: { planId: "free" },
    permission: "subscriptions.change",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: plan,
  },
  "subscription-plans POST /subscriptions/cancel": {
    path: "/subscriptions/cancel",
    body: {},
    permission: "subscriptions.cancel",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: plan,
  },
  // Story 3.7: starting a paid plan change is the same permission as switching plans; without a payment gateway it is
  // 503 NOT_CONFIGURED for the roles that pass.
  "subscription-plans POST /subscriptions/checkout": {
    path: "/subscriptions/checkout",
    body: { planId: "pro" },
    permission: "subscriptions.change",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: plan,
  },
  // Story 14.12: the same permission; with recurringSubscriptions off, as here, it is 404 for the roles that pass.
  "subscription-plans POST /subscriptions/start": {
    path: "/subscriptions/start",
    body: { planId: "pro" },
    permission: "subscriptions.change",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: plan,
  },
  "subscription-plans POST /subscriptions/start/close": {
    path: "/subscriptions/start/close",
    body: {},
    permission: "subscriptions.change",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: plan,
  },
  "subscription-plans POST /subscriptions/resume": {
    path: "/subscriptions/resume",
    body: {},
    permission: "subscriptions.change",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: plan,
  },
  "subscription-plans POST /subscriptions/portal": {
    path: "/subscriptions/portal",
    body: {},
    permission: "subscriptions.change",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: plan,
  },
  "subscription-plans POST /plans": "exempt",
  // Story 3.7: the payment provider's webhook (no caller, no workspace); its guard is the signature check.
  "subscription-plans POST /plans/webhook": "exempt",
  "metered-usage POST /events": {
    path: "/events",
    body: { meterKey: "m", value: 1 },
    permission: "usage.record",
    allowed: EVERYONE,
    apiKey: "defaults",
    noSession: 400,
    noCtx: 400,
    app: () => appOf((app) => app.route("/", createMeteringRoutes())),
  },
  "metered-usage POST /meters": "exempt",
  "public-api-keys POST /api-keys": {
    path: "/api-keys",
    body: { name: "k", scopes: ["read"], role: "member" },
    permission: "api_keys.create",
    allowed: OWNER_ADMIN,
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 400,
    noCtx: 400,
    app: keys,
  },
  "public-api-keys DELETE /api-keys/:id": {
    path: "/api-keys/key_missing",
    permission: "api_keys.revoke",
    allowed: OWNER_ADMIN,
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 400,
    noCtx: 400,
    app: keys,
  },
  "edge-traffic-armor POST /armor/rules": {
    path: "/armor/rules",
    body: { ipOrCidr: "192.0.2.10", action: "block" },
    permission: "ip_rules.write",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 400,
    noCtx: 400,
    app: armor,
  },
  "edge-traffic-armor DELETE /armor/rules": {
    path: "/armor/rules",
    body: { ipOrCidr: "192.0.2.10" },
    permission: "ip_rules.write",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 400,
    noCtx: 400,
    app: armor,
  },
  "in-app-notifications POST /notifications": {
    path: "/notifications",
    body: { userId: "u_target", title: "t", body: "b" },
    permission: "notifications.send",
    allowed: OWNER_ADMIN,
    apiKey: "defaults",
    noSession: 401,
    noCtx: 403,
    app: () => appOf((app) => app.route("/", createNotificationRoutes())),
  },
  "in-app-notifications PATCH /notifications/:id/read": "exempt",
  "in-app-notifications POST /notifications/mark-all-read": "exempt",
  "in-app-notifications DELETE /notifications/:id": "exempt",
  "audit-trail POST /audit/events": {
    path: "/audit/events",
    body: { action: "doc.viewed", targetType: "doc", targetId: "d1" },
    permission: "audit_events.record",
    allowed: EVERYONE,
    apiKey: "defaults",
    noSession: 400,
    noCtx: 400,
    app: () => appOf((app) => app.route("/", createAuditRoutes())),
  },
  ...Object.fromEntries(
    (
      [
        ["POST base", "POST", "/pins", "entities.create"],
        ["PATCH ${base}/:id", "PATCH", "/pins/00000000-0000-4000-8000-000000000000", "entities.update"],
        ["DELETE ${base}/:id", "DELETE", "/pins/00000000-0000-4000-8000-000000000000", "entities.delete"],
      ] as const
    ).map(([key, method, path, permission]) => [
      `dynamic-entities ${key}`,
      {
        path,
        ...(method === "DELETE" ? {} : { body: { title: "x" } }),
        permission,
        allowed: EVERYONE,
        apiKey: "defaults",
        noSession: 401,
        noCtx: 400,
        app: () => appOf((app) => app.route("/", createEntityRoutes({ entities: ENTITIES }))),
      } satisfies Pin,
    ]),
  ),
  // multi-workspace reads the caller's membership itself, so "no ctx" acts as the signed-in member; keys are refused.
  "multi-workspace DELETE /workspaces/:id": {
    path: `/workspaces/${WS}`,
    permission: "workspace.delete",
    allowed: ["owner"],
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 401,
    noCtx: 403,
    app: workspaces,
  },
  "multi-workspace PATCH /workspaces/:id": {
    path: `/workspaces/${WS}`,
    body: { name: "Renamed" },
    permission: "workspace.rename",
    allowed: OWNER_ADMIN,
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 401,
    noCtx: 403,
    app: workspaces,
  },
  // Story 14.8. The owner here has two-factor on (appOf); without it the rule cannot be set (core-auth's two-factor.test.ts).
  "multi-workspace PUT /workspaces/:id/two-factor": {
    path: `/workspaces/${WS}/two-factor`,
    body: { rule: "admins" },
    permission: "workspace.set_two_factor",
    allowed: ["owner"],
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 401,
    noCtx: 403,
    app: workspaces,
  },
  "multi-workspace POST /workspaces/:id/invites": {
    path: `/workspaces/${WS}/invites`,
    body: { role: "member" },
    permission: "invites.create",
    allowed: OWNER_ADMIN,
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 401,
    noCtx: 403,
    app: workspaces,
  },
  "multi-workspace DELETE /workspaces/:id/invites/:token": {
    path: `/workspaces/${WS}/invites/inv_pinned`,
    permission: "invites.revoke",
    allowed: OWNER_ADMIN,
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 401,
    noCtx: 403,
    app: workspaces,
  },
  "multi-workspace DELETE /workspaces/:id/members/:userId": {
    path: `/workspaces/${WS}/members/u_target`,
    permission: "members.remove",
    allowed: OWNER_ADMIN,
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 401,
    noCtx: 403,
    app: workspaces,
  },
  "multi-workspace PATCH /workspaces/:id/members/:userId": {
    path: `/workspaces/${WS}/members/u_target`,
    body: { role: "member" },
    permission: "members.set_role",
    allowed: OWNER_ADMIN,
    apiKey: "API_KEY_FORBIDDEN",
    noSession: 401,
    noCtx: 403,
    app: workspaces,
  },
  "multi-workspace POST /workspaces": "exempt",
  "multi-workspace POST /workspaces/invites/:token/accept": "exempt",
  // rbac-policy: the owner only (as before: a non-owner needed a grant, and no grant exists here).
  "rbac-policy POST /roles": {
    path: "/roles",
    body: { name: "New" },
    permission: "roles.write",
    allowed: ["owner"],
    apiKey: "defaults",
    noSession: 401,
    noCtx: 400,
    app: rbac,
  },
  "rbac-policy POST /roles/assign": {
    path: "/roles/assign",
    body: { userId: "u_target", roleId: "role_pin" },
    permission: "roles.assign",
    allowed: ["owner"],
    apiKey: "defaults",
    noSession: 401,
    noCtx: 400,
    app: rbac,
  },
  "rbac-policy POST /roles/revoke": {
    path: "/roles/revoke",
    body: { userId: "u_target", roleId: "role_pin" },
    permission: "roles.assign",
    allowed: ["owner"],
    apiKey: "defaults",
    noSession: 401,
    noCtx: 400,
    app: rbac,
  },
  ...Object.fromEntries(["/auth/signup", "/auth/login", "/auth/logout", "/auth/magic-link/confirm"].map((p) => [`core-auth POST ${p}`, "exempt" as const])),
  "core-auth POST /auth/sessions/revoke-others": "exempt",
  "core-auth DELETE /auth/sessions/:id": "exempt",
  "core-auth POST /auth/email-change/request": "exempt",
  "core-auth POST /auth/email-change/confirm": "exempt",
  "core-auth POST /auth/account/delete": "exempt",
  "core-auth POST /auth/two-factor/setup": "exempt",
  "core-auth POST /auth/two-factor/enable": "exempt",
  "core-auth POST /auth/two-factor/disable": "exempt",
  "core-auth POST /auth/two-factor/recovery-codes": "exempt",
  "core-auth POST /auth/two-factor/verify": "exempt",
  "core-auth ALL /auth/*": "exempt",
  ...Object.fromEntries(
    [
      "POST /platform/workspaces/:id/credits",
      "POST /platform/workspaces/:id/suspend",
      "POST /platform/workspaces/:id/unsuspend",
      "PUT /platform/workspaces/:id/flags/:flagKey",
      "DELETE /platform/workspaces/:id/flags/:flagKey",
      "POST /platform/users/:uid/approve",
      "POST /platform/users/:uid/reject",
    ].map((r) => [`platform-admin ${r}`, "exempt" as const]),
  ),
};

type Caller = { role: Role; apiKey?: boolean } | "no-session" | "no-ctx";

async function send(pin: Pin, method: string, caller: Caller): Promise<{ status: number; code?: string }> {
  const headers: Record<string, string> = {};
  if (caller === "no-session") headers["x-session"] = "none";
  else if (caller === "no-ctx") Object.assign(headers, { "x-no-ctx": "1", "x-test-user": USER.member });
  else
    Object.assign(headers, {
      "x-test-user": caller.apiKey ? "apikey:k1" : USER[caller.role],
      "x-test-role": caller.role,
      ...(caller.apiKey ? { "x-api-key": "1" } : {}),
    });
  if (pin.body !== undefined) headers["content-type"] = "application/json";
  const res = await pin.app().request(pin.path, { method, headers, ...(pin.body !== undefined ? { body: JSON.stringify(pin.body) } : {}) }, { DB: db });
  const text = await res.text();
  let code: string | undefined;
  try {
    const body = JSON.parse(text) as { error?: { code?: string } | string; code?: string };
    code = typeof body.error === "object" ? body.error?.code : body.code;
  } catch {
    code = undefined;
  }
  return { status: res.status, code };
}

beforeEach(async () => {
  expect.hasAssertions();
  await reset();
});

const ROUTES = productionRoutes();

describe("route permission defaults without a resolver (story 3.4)", () => {
  it("every mutating route of the production bricks has a pin, and every pin a route", () => {
    const keysSeen = ROUTES.map((r) => `${r.brick} ${r.route.method} ${r.route.path}`);
    expect(keysSeen.length).toBeGreaterThan(30);
    for (const k of keysSeen) expect(PINS, `no pin for ${k}`).toHaveProperty([k]);
    for (const k of Object.keys(PINS)) expect(keysSeen, `pin for a route the gate does not see: ${k}`).toContain(k);
    for (const r of ROUTES)
      expect(PINS[`${r.brick} ${r.route.method} ${r.route.path}`] === "exempt", `${r.brick} ${r.route.method} ${r.route.path}`).toBe(!r.route.checked);
  });

  it.each(ROUTES.filter((r) => r.route.checked).map((r) => [`${r.brick} ${r.route.method} ${r.route.path}`, r] as const))(
    "%s allows exactly today's roles",
    async (key, r) => {
      const pin = PINS[key] as Pin;
      expect(r.route.permissionIds).toContain(pin.permission);
      // The declared default is today's rule.
      expect([...r.table!.permissions[pin.permission]!.defaultRoles].sort()).toEqual([...pin.allowed].sort());
      const method = r.route.method;
      for (const role of ROLES) {
        await reset();
        const res = await send(pin, method, { role });
        if (pin.allowed.includes(role)) {
          expect(res.code, `${role} must pass (got ${res.status})`).not.toBe("FORBIDDEN_PERMISSION");
          expect([401, 403, 500], `${role} must be served (got ${res.status} ${res.code})`).not.toContain(res.status);
        } else {
          expect(res.status, `${role} must be refused`).toBe(403);
          expect(res.code).toBe("FORBIDDEN_PERMISSION");
        }
      }
      for (const role of ["admin", "member"] as const) {
        await reset();
        const res = await send(pin, method, { role, apiKey: true });
        if (pin.apiKey === "API_KEY_FORBIDDEN") {
          expect(res.status, `API key (${role})`).toBe(403);
          expect(res.code).toBe("API_KEY_FORBIDDEN");
        } else if (pin.allowed.includes(role)) {
          expect(res.code, `API key (${role}) must pass`).not.toBe("FORBIDDEN_PERMISSION");
        } else {
          expect(res.status, `API key (${role}) must be refused`).toBe(403);
          expect(res.code).toBe("FORBIDDEN_PERMISSION");
        }
      }
      await reset();
      expect((await send(pin, method, "no-session")).status, "no session").toBe(pin.noSession);
      expect((await send(pin, method, "no-ctx")).status, "no verified context").toBe(pin.noCtx);
    },
  );
});

// Story 3.9: permissioned routes that change nothing (the gate lists mutating routes only), pinned by hand the same way.
// audit-trail's `audit_events.read` guards reading every actor's events; its defaults are every member, as the routes
// allowed before it existed. A caller's own events (`actor=self`) need no permission.
const auditApp = (resolver?: "session" | "api-key") =>
  appOf((app) => {
    if (resolver)
      app.use("*", async (c, next) => {
        c.set(PERMISSION_RESOLVER_VAR as never, createPermissionResolver(db, { apiKey: resolver === "api-key" }) as never);
        await next();
      });
    app.route("/", createAuditRoutes());
  });
const READ_PINS: Record<string, Pin & { brick: string; method: "GET" }> = {
  "audit-trail GET /audit/events": {
    brick: "audit-trail",
    method: "GET",
    path: "/audit/events",
    permission: "audit_events.read",
    allowed: EVERYONE,
    apiKey: "defaults",
    noSession: 400,
    noCtx: 400,
    app: () => auditApp(),
  },
  "audit-trail GET /audit/export": {
    brick: "audit-trail",
    method: "GET",
    path: "/audit/export",
    permission: "audit_events.read",
    allowed: EVERYONE,
    apiKey: "defaults",
    noSession: 400,
    noCtx: 400,
    app: () => auditApp(),
  },
};

describe("permissioned read routes keep their defaults (story 3.9)", () => {
  it.each(Object.entries(READ_PINS))(
    "%s allows exactly today's roles, API keys by their role, and a custom role only through the exact grant",
    async (_key, pin) => {
      const table = Object.values(tables[`../bricks/${pin.brick}/src/permissions.ts`] ?? {})[0]!;
      expect([...table.permissions[pin.permission]!.defaultRoles].sort()).toEqual([...pin.allowed].sort());
      expect(sources[`../bricks/${pin.brick}/src/routes.ts`]).toContain(`"${pin.permission}"`);
      for (const role of ROLES) {
        await reset();
        expect((await send(pin, pin.method, { role })).status, role).toBe(200);
        if (role !== "owner") expect((await send(pin, pin.method, { role, apiKey: true })).status, `API key (${role})`).toBe(200);
      }
      expect((await send(pin, pin.method, "no-session")).status, "no session").toBe(pin.noSession);
      expect((await send(pin, pin.method, "no-ctx")).status, "no verified context").toBe(pin.noCtx);

      // A role outside the defaults (a custom one) is refused without a grant; with rbac-policy's resolver it passes
      // through the exact grant `audit-trail/audit_events:read` only: never a wildcard, never for an API key.
      const custom = async (resolver: "session" | "api-key" | undefined) => {
        const res = await auditApp(resolver).request(pin.path, { headers: { "x-test-user": "u_target", "x-test-role": "guest" } }, { DB: db });
        const body = (await res
          .text()
          .then((t) => JSON.parse(t) as unknown)
          .catch(() => ({}))) as { error?: { code?: string } };
        return { status: res.status, code: body.error?.code };
      };
      const grant = async (resource: string, action: string) => {
        await db.prepare("DELETE FROM rbac_permissions WHERE role_id = 'role_pin'").run();
        await db.prepare("INSERT INTO rbac_permissions (role_id, resource, action) VALUES ('role_pin', ?, ?)").bind(resource, action).run();
      };
      await reset();
      expect(await custom(undefined)).toEqual({ status: 403, code: "FORBIDDEN_PERMISSION" });
      await db.prepare("INSERT INTO rbac_role_assignments (workspace_id, user_id, role_id) VALUES (?, 'u_target', 'role_pin')").bind(WS).run();
      expect((await custom("session")).status, "assigned role, no grant").toBe(403);
      await grant("*", "*");
      expect((await custom("session")).status, "wildcard grant").toBe(403);
      await grant("audit-trail/audit_events", "*");
      expect((await custom("session")).status, "wildcard action").toBe(403);
      await grant("audit-trail/audit_events", "read");
      expect((await custom("session")).status, "exact grant").toBe(200);
      expect((await custom("api-key")).status, "exact grant, API key").toBe(403);
      // Its own events need no permission at all.
      if (pin.path === "/audit/events") {
        await db.prepare("DELETE FROM rbac_role_assignments").run();
        const own = await auditApp().request("/audit/events?actor=self", { headers: { "x-test-user": "u_target", "x-test-role": "guest" } }, { DB: db });
        expect(own.status).toBe(200);
      }
    },
  );
});
