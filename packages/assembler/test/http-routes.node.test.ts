// Story 6.11: brick routes declared one by one (manifest `httpRoutes`): the manifest rules, the OpenAPI operations made
// from them (instead of the route-prefix placeholders) and which of them become the app's MCP tools (fail closed).
import { describe, expect, test } from "vitest";
import { ManifestSchema, assemble, generateOpenApiSpec } from "../src/index.ts";
import type { Catalog } from "../src/index.ts";
import { declaredToolExclusion, deriveMcpTools } from "../src/mcp-tools.ts";
import { resolveDeclaredRoutes } from "../src/declared-routes.ts";
import { catalog } from "../catalog.generated.ts";

type Manifest = Catalog["bricks"][string]["manifest"];
type Route = NonNullable<Manifest["httpRoutes"]>[number];

describe("the manifest's httpRoutes (story 6.11)", () => {
  const base = structuredClone(catalog.bricks["edge-traffic-armor"]!.manifest) as Record<string, unknown>;
  const errorsOf = (patch: (m: Record<string, any>) => void): string[] => {
    const m = structuredClone(base) as Record<string, any>;
    patch(m);
    const parsed = ManifestSchema.safeParse(m);
    return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
  };

  test("every shipped declaration is valid", () => {
    for (const { manifest } of Object.values(catalog.bricks)) expect(ManifestSchema.safeParse(manifest).success, manifest.id).toBe(true);
    expect(errorsOf(() => {})).toEqual([]);
  });

  test("answers are success statuses, at least one, each with a bounded schema or none (story 15.12)", () => {
    const answers = (value: unknown, i = 0) => errorsOf((m) => void (m.httpRoutes[i].answers = value));
    expect(answers({ "200": { schema: { type: "object" } }, "204": {} })).toEqual([]);
    expect(answers({}).join()).toContain("at least one status");
    for (const status of ["2XX", "302", "404", "default", "20"]) expect(answers({ [status]: {} }), status).not.toEqual([]);
    expect(answers({ "200": { schema: "object" } })).not.toEqual([]);
    expect(answers({ "200": { schema: {}, description: "x" } })).not.toEqual([]);
    expect(answers({ "200": { schema: { description: "x".repeat(16_384) } } }).join()).toContain("at most 16 KiB");
    const wildcard = errorsOf((m) => {
      m.permissionExempt = [{ method: "ALL", path: "/armor/*", reason: "a library handles every one of these", guard: "handler", kind: "auth" }];
      m.httpRoutes.push({ method: "ALL", path: "/armor/*", operationId: "armor_all", summary: "All", exempt: "auth", answers: { "200": {} } });
    });
    expect(wildcard.join()).toContain("a wildcard route is not one operation, so it has no answers");
  });

  test("invalid declarations are refused, each with its reason", () => {
    const route = (extra: Partial<Route>) => ({ method: "POST", path: "/armor/x", operationId: "do_x", summary: "Do x", ...extra });
    const cases: Array<[string, (m: Record<string, any>) => void, string]> = [
      ["duplicate route", (m) => m.httpRoutes.push({ ...m.httpRoutes[0], operationId: "other" }), "more than once"],
      [
        "duplicate operationId",
        (m) => m.httpRoutes.push(route({ operationId: m.httpRoutes[0].operationId, permission: "ip_rules.write" })),
        "used more than once",
      ],
      ["undeclared permission", (m) => m.httpRoutes.push(route({ permission: "ip_rules.read" })), "not in this brick's permissions"],
      ["write with neither", (m) => m.httpRoutes.push(route({})), "neither the permission it checks nor its exemption"],
      ["write with both", (m) => m.httpRoutes.push(route({ permission: "ip_rules.write", exempt: "self" })), "both a permission and an exemption"],
      ["exempt without its entry", (m) => m.httpRoutes.push(route({ exempt: "operator" })), "permissionExempt has no POST /armor/x"],
      [
        "exempt with another kind",
        (m) => {
          m.permissionExempt = [{ method: "POST", path: "/armor/x", reason: "operators only change this", guard: "platformOperatorRefusal", kind: "operator" }];
          m.httpRoutes.push(route({ exempt: "webhook" }));
        },
        'its permissionExempt kind is "operator"',
      ],
      [
        "an exemption with no declared route",
        (m) => {
          m.permissionExempt = [{ method: "POST", path: "/armor/y", reason: "operators only change this", guard: "platformOperatorRefusal", kind: "operator" }];
        },
        "has no route in httpRoutes",
      ],
      ["a GET that is exempt", (m) => m.httpRoutes.push(route({ method: "GET", exempt: "public" })), "a GET route is never exempt"],
      ["a GET with an Idempotency-Key", (m) => m.httpRoutes.push(route({ method: "GET", idempotencyKey: "optional" })), "takes no Idempotency-Key"],
      ["a bad path", (m) => m.httpRoutes.push(route({ path: "/armor/../x", permission: "ip_rules.write" })), "Invalid string"],
      ["an unreadable operationId", (m) => m.httpRoutes.push(route({ operationId: "Do X", permission: "ip_rules.write" })), "Invalid string"],
    ];
    for (const [name, patch, message] of cases) expect(errorsOf(patch).join("\n"), name).toContain(message);
  });
});

// A small app: a workspace guard, a key brick (identity alternative + MCP authenticator), an audit provider, and a brick
// declaring one route of every kind a tool must never be, beside two that are tools.
const brick = (id: string, extra: Partial<Manifest> = {}): Catalog["bricks"][string] => ({
  manifest: {
    manifestVersion: 2,
    kind: "brick",
    id,
    version: "1.0.0",
    trust: "first-party",
    isolation: "none",
    provides: [],
    requires: [],
    migrations: [],
    routePrefixes: [],
    npmDependencies: {},
    settings: {},
    worker: { package: `@x/${id}`, routes: [] },
    ...extra,
  } as Manifest,
  files: {},
});
const guard = brick("guard-brick", {
  provides: ["workspace-context"],
  worker: { package: "@x/guard-brick", guard: { export: "wsGuard", capability: "workspace-context" }, routes: [] },
});
const keyRoutes: Route[] = [
  { method: "GET", path: "/keys", operationId: "list_keys", summary: "List keys", permission: "keys.read" },
  { method: "POST", path: "/keys", operationId: "create_key", summary: "Create a key", permission: "keys.create" },
];
const keys = brick("key-brick", {
  provides: ["api-key-auth"],
  requires: ["workspace-context"],
  routePrefixes: ["keys"],
  permissions: [
    { id: "keys.read", description: "Read keys", defaultRoles: ["owner", "admin"] },
    { id: "keys.create", description: "Create keys", defaultRoles: ["owner", "admin"] },
  ],
  httpRoutes: keyRoutes,
  worker: {
    package: "@x/key-brick",
    identityAlternative: { export: "keyIdentity" },
    mcpAuthenticator: { export: "keyMcpAuth", auditWith: "audit-logging.recorder", keyRoles: ["member", "admin"] },
    routes: [{ factory: "createKeyRoutes", mountAt: "/api", options: {}, guardWith: "workspace-context", guardPaths: ["/api/keys", "/api/keys/*"] }],
  },
});
const audit = brick("audit-brick", {
  provides: ["audit-logging"],
  worker: { package: "@x/audit-brick", capabilityExports: { "audit-logging": ["recorder"] }, routes: [] },
});
const exempt = (method: Route["method"], path: string, kind: NonNullable<Route["exempt"]>) => ({
  method: method as "POST",
  path,
  reason: "a route of this kind, for the test",
  guard: "someGuard",
  kind,
});
const widgetRoutes: Route[] = [
  { method: "GET", path: "/widgets", operationId: "list_widgets", summary: "List widgets", query: { limit: { type: "integer" } } },
  {
    method: "POST",
    path: "/widgets",
    operationId: "create_widget",
    summary: "Create a widget",
    permission: "widgets.write",
    idempotencyKey: "optional",
    body: { from: "WidgetSchema", required: true, schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  },
  { method: "DELETE", path: "/widgets/:id", operationId: "delete_widget", summary: "Delete a widget", permission: "widgets.write", tool: false },
  { method: "POST", path: "/widgets/operator", operationId: "widget_operator", summary: "Operator", exempt: "operator" },
  { method: "POST", path: "/widgets/owner", operationId: "widget_owner", summary: "Owner", exempt: "owner" },
  { method: "POST", path: "/widgets/auth", operationId: "widget_auth", summary: "Auth", exempt: "auth" },
  { method: "POST", path: "/widgets/webhook", operationId: "widget_webhook", summary: "Webhook", exempt: "webhook" },
  { method: "POST", path: "/widgets/public", operationId: "widget_public", summary: "Public", exempt: "public" },
  { method: "POST", path: "/widgets/self", operationId: "widget_self", summary: "Self", exempt: "self" },
  { method: "GET", path: "/open/status", operationId: "widget_status", summary: "Outside the guard" },
  { method: "POST", path: "/open/login", operationId: "widget_login", summary: "Sign in", exempt: "auth" },
  // Owner-only: no API key (member or admin) can ever hold widgets.purge.
  { method: "POST", path: "/widgets/purge", operationId: "purge_widgets", summary: "Purge widgets", permission: "widgets.purge" },
  { method: "GET", path: "/widgets/purged", operationId: "list_purged_widgets", summary: "List purged widgets", permission: "widgets.purge" },
  { method: "ALL", path: "/widgets/lib/*", operationId: "widget_lib", summary: "A library handler", exempt: "auth" },
];
const widgets = brick("widget-brick", {
  requires: ["workspace-context"],
  routePrefixes: ["widgets", "open"],
  permissions: [
    { id: "widgets.write", description: "Change widgets", defaultRoles: ["owner", "admin"] },
    { id: "widgets.purge", description: "Purge widgets", defaultRoles: ["owner"] },
  ],
  permissionExempt: (["operator", "owner", "auth", "webhook", "public", "self"] as const)
    .map((kind) => exempt("POST", `/widgets/${kind}`, kind))
    .concat([exempt("ALL", "/widgets/lib/*", "auth"), exempt("POST", "/open/login", "auth")]),
  httpRoutes: widgetRoutes,
  worker: {
    package: "@x/widget-brick",
    routes: [{ factory: "createWidgets", mountAt: "/api", options: {}, guardWith: "workspace-context", guardPaths: ["/api/widgets", "/api/widgets/*"] }],
  },
});
// No declarations: the placeholders and no tools, as before.
const legacy = brick("legacy-brick", {
  requires: ["workspace-context"],
  routePrefixes: ["legacy"],
  worker: {
    package: "@x/legacy-brick",
    routes: [{ factory: "createLegacy", mountAt: "/api", options: {}, guardWith: "workspace-context", guardPaths: ["/api/legacy", "/api/legacy/*"] }],
  },
});
// Serves declared entities behind the workspace guard (their CRUD operationIds are list_<entity> and so on).
const records = brick("records-brick", {
  requires: ["workspace-context"],
  worker: {
    package: "@x/records-brick",
    routes: [
      {
        factory: "createRecords",
        mountAt: "/api",
        options: { entities: { $entities: true } },
        guardWith: "workspace-context",
        guardPaths: ["/api/{entity}", "/api/{entity}/*"],
      },
    ],
  },
});
const app = catalogOf(guard, keys, audit, widgets, legacy);
function catalogOf(...bricks: Array<Catalog["bricks"][string]>): Catalog {
  return { bricks: Object.fromEntries(bricks.map((b) => [b.manifest.id, b])) };
}
const BRICKS = ["guard-brick", "key-brick", "audit-brick", "widget-brick", "legacy-brick"];

describe("declared routes in the OpenAPI document (story 6.11)", () => {
  const spec = generateOpenApiSpec({ project: "p", bricks: BRICKS } as never, app);

  test("a declaring brick gets exactly its declared operations; a brick without declarations keeps its placeholders", () => {
    const widgetPaths = Object.keys(spec.paths).filter((p) => (spec.paths[p] as Record<string, unknown>)["x-px-brick"] === "widget-brick");
    expect(widgetPaths.sort()).toEqual(
      [
        "/api/open/login",
        "/api/open/status",
        "/api/widgets",
        "/api/widgets/auth",
        "/api/widgets/operator",
        "/api/widgets/owner",
        "/api/widgets/public",
        "/api/widgets/purge",
        "/api/widgets/purged",
        "/api/widgets/self",
        "/api/widgets/webhook",
        "/api/widgets/{id}",
      ].sort(),
    );
    // The wildcard library handler is no single operation.
    expect(Object.keys(spec.paths).some((p) => p.includes("*") || p.includes("/lib"))).toBe(false);
    expect((spec.paths["/api/legacy"] as Record<string, any>).get.operationId).toBe("get_legacy-brick_legacy".replace(/-/g, "_"));
    expect((spec.paths["/api/legacy"] as Record<string, any>).post).toBeDefined();
  });

  test("each operation carries its facts: id, security by guard, path, query and Idempotency-Key parameters, body", () => {
    const create = (spec.paths["/api/widgets"] as Record<string, any>).post;
    expect(create).toMatchObject({
      operationId: "create_widget",
      summary: "Create a widget",
      "x-px-brick": "widget-brick",
      "x-px-permission": "widget-brick/widgets.write",
      "x-px-idempotency-key": "optional",
      security: [
        { BearerAuth: [], WorkspaceHeader: [] },
        { SessionCookie: [], WorkspaceHeader: [] },
      ],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name"] } } } },
    });
    expect(create.parameters.map((p: { name: string; in: string }) => `${p.in}:${p.name}`)).toEqual(["header:X-Workspace-Id", "header:Idempotency-Key"]);
    const list = (spec.paths["/api/widgets"] as Record<string, any>).get;
    expect(list.parameters.map((p: { name: string; in: string }) => `${p.in}:${p.name}`)).toEqual(["header:X-Workspace-Id", "query:limit"]);
    const del = (spec.paths["/api/widgets/{id}"] as Record<string, any>).delete;
    expect(del).toMatchObject({ operationId: "delete_widget", "x-px-tool": false });
    expect(del.parameters.map((p: { name: string; in: string }) => `${p.in}:${p.name}`)).toEqual(["header:X-Workspace-Id", "path:id"]);
    expect((spec.paths["/api/widgets/webhook"] as Record<string, any>).post).toMatchObject({ "x-px-exempt": "webhook" });
    // Outside every workspace guard: no workspace header, bearer or session only.
    const status = (spec.paths["/api/open/status"] as Record<string, any>).get;
    expect(status.security).toEqual([{ BearerAuth: [] }, { SessionCookie: [] }]);
    expect(status.parameters).toBeUndefined();
    // An auth route (sign-up, sign-in) has no caller yet: no security, like webhook and public routes.
    expect((spec.paths["/api/open/login"] as Record<string, any>).post).toMatchObject({ "x-px-exempt": "auth", security: [] });
  });

  test("two operations of one app sharing an operationId fail assembly, naming both", () => {
    // An entity whose CRUD ids differ from every declared one assembles; once a declared route takes list_widgets_x, refused.
    const clash = assemble(
      { project: "widgets-app", bricks: [...BRICKS, "records-brick"], entities: [{ name: "widgets_x", fields: [{ name: "title", type: "text" }] }] },
      catalogOf(guard, keys, audit, widgets, legacy, records),
    );
    expect(clash.ok, clash.ok ? "" : clash.errors.join("; ")).toBe(true);
    const renamed = {
      ...widgets,
      manifest: { ...widgets.manifest, httpRoutes: [...widgetRoutes.slice(1), { ...widgetRoutes[0]!, operationId: "list_widgets_x" }] },
    } as Catalog["bricks"][string];
    const refused = assemble(
      { project: "widgets-app", bricks: [...BRICKS, "records-brick"], entities: [{ name: "widgets_x", fields: [{ name: "title", type: "text" }] }] },
      catalogOf(guard, keys, audit, renamed, legacy, records),
    );
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.errors).toEqual([
      'operationId "list_widgets_x" is used twice: by GET /api/widgets (brick widget-brick) and by GET /api/widgets_x (entity widgets_x); rename the entity or the route',
    ]);
  });
});

describe("what a declared route answers (story 15.12)", () => {
  const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
  const withRoutes = (change: (route: Route) => void) => {
    const own = structuredClone(app);
    for (const route of own.bricks["widget-brick"]!.manifest.httpRoutes!) change(route);
    return generateOpenApiSpec({ project: "p", bricks: BRICKS } as never, own).paths as Record<string, Record<string, any>>;
  };

  test("each status is in the document with its schema, or with no body", () => {
    const paths = withRoutes((route) => {
      if (route.path === "/widgets") route.answers = { "200": { schema }, "204": {} };
    });
    const { responses } = paths["/api/widgets"]!.get;
    expect(Object.keys(responses)).toEqual(["200", "204", "default"]);
    expect(responses["200"].content["application/json"].schema).toEqual(schema);
    expect(responses["204"]).toEqual({ description: "Done, with no body" });
  });

  test("only a write that has answers and no body says that it takes none", () => {
    const paths = withRoutes((route) => {
      if (route.method !== "ALL") route.answers = { "200": { schema } };
    });
    for (const item of Object.values(paths))
      for (const [method, operation] of Object.entries(item))
        if (operation["x-px-brick"] === "widget-brick")
          expect(operation["x-px-body"], `${method} ${operation.operationId}`).toBe(method === "get" || operation.requestBody ? undefined : "none");
  });

  test("a brick from before `answers` has the operations it had", () => {
    for (const item of Object.values(withRoutes(() => {})))
      for (const operation of Object.values(item)) {
        if (operation["x-px-brick"] !== "widget-brick") continue;
        expect(operation).not.toHaveProperty("x-px-body");
        expect(operation.responses["2XX"].content["application/json"].schema).toEqual({ type: "object", additionalProperties: true });
      }
  });

  test("a field named like a secret is answered only where this list says why", () => {
    const signsIn = "the caller's own new session, for a client without cookies";
    const invite = "the invite link itself, for people who may hand it out or accept it";
    const allowed: Record<string, string> = {
      "POST /auth/signup token": signsIn,
      "POST /auth/signup session.token": signsIn,
      "POST /auth/login token": signsIn,
      "POST /auth/login session.token": signsIn,
      "POST /auth/two-factor/verify token": signsIn,
      "POST /auth/two-factor/verify session.token": signsIn,
      "POST /auth/two-factor/setup secret": "shown once to the person who sets it up, for their authenticator app",
      "POST /auth/two-factor/setup otpauthUrl": "the same secret as a link, for the QR code",
      "POST /auth/two-factor/enable recoveryCodes": "shown once to the person they belong to",
      "POST /auth/two-factor/recovery-codes recoveryCodes": "shown once to the person they belong to",
      "GET /auth/two-factor recoveryCodesLeft": "a number",
      "GET /auth/methods passwords": "whether people sign in with a password",
      "GET /auth/methods turnstileSiteKey": "the public half of the key, which the page needs",
      "GET /auth/methods passkeys": "whether passkeys are on",
      "GET /auth/methods emailOtp": "whether codes by email are on",
      "GET /workspaces/invites/mine invites[].token": invite,
      "POST /workspaces/:id/invites token": invite,
      "GET /workspaces/:id/invites invites[].token": invite,
      "DELETE /workspaces/:id/invites/:token token": "the token the caller sent; the invite is gone",
      "GET /checkout/sessions/:id session.provider_ref": "the provider's name for the order, for people who read every session; it pays nothing",
      "GET /api-keys keys": "the list of keys, without the keys themselves",
      "GET /api-keys keys[].key_prefix": "the first characters, to tell keys apart",
      "POST /api-keys key": "the facts about the key, without the key itself",
      "POST /api-keys key.key_prefix": "the first characters, to tell keys apart",
      "POST /api-keys rawKey": "the new key, shown once to the person who made it",
    };
    const found = new Set<string>();
    const walk = (route: string, at: string, one: Record<string, any>) => {
      for (const [name, value] of Object.entries((one.properties ?? {}) as Record<string, Record<string, any>>)) {
        const path = at ? `${at}.${name}` : name;
        if (/secret|token|hash|passw|passkey|credential|signature|otp|code|key(?!word)|salt|provider_ref/i.test(name)) found.add(`${route} ${path}`);
        walk(route, path, value);
      }
      for (const form of one.oneOf ?? []) walk(route, at, form);
      if (one.items) walk(route, `${at}[]`, one.items);
    };
    for (const { manifest } of Object.values(catalog.bricks))
      for (const route of manifest.httpRoutes ?? [])
        for (const { schema: answer } of Object.values(route.answers ?? {})) if (answer) walk(`${route.method} ${route.path}`, "", answer);
    expect([...found].sort()).toEqual(Object.keys(allowed).sort());
  });
});

describe("operation ids and the tables of an app (story 15.12)", () => {
  // The ids a table gets start with these verbs, so a declared route that has one takes a table's name away from the app.
  const TABLE_VERB = /^(?:list|get|create|update|delete)_/;
  // Older than this rule. They are the names of released MCP tools and operations, so they stay.
  const OLDER = [
    "create_api_key",
    "create_role",
    "delete_notification",
    "delete_own_account",
    "get_auth_methods",
    "get_current_subscription",
    "get_current_user",
    "get_two_factor",
    "get_unread_notification_count",
    "get_usage_summary",
    "list_api_keys",
    "list_armor_incidents",
    "list_ip_rules",
    "list_mcp_connections",
    "list_meters",
    "list_notifications",
    "list_own_sessions",
    "list_plans",
    "list_roles",
    "list_unapplied_plan_payments",
  ];

  test("no newly declared route takes an id that a table could have", () => {
    const ids = Object.values(catalog.bricks).flatMap(({ manifest }) => (manifest.httpRoutes ?? []).map((route) => route.operationId));
    expect(ids.filter((id) => TABLE_VERB.test(id)).sort()).toEqual(OLDER);
  });

  test("an app with workspaces and checkout can have tables called invoices, members and invites", () => {
    const table = (name: string) => ({ name, fields: [{ name: "title", type: "text", required: true }] });
    const names = ["invoice", "invoices", "member", "members", "invite", "invites", "workspace"];
    const bricks = ["core-auth", "multi-workspace", "omnichannel-outbound", "dynamic-entities", "checkout-gateway"];
    const result = assemble({ project: "own-tables", bricks, entities: names.map(table) } as never, catalog);
    expect(result.ok ? [] : result.errors).toEqual([]);
  });
});

describe("which declared routes are tools (story 6.11, fail closed)", () => {
  const resolved = resolveDeclaredRoutes("widget-brick", widgets.manifest);
  const why = (operationId: string) =>
    declaredToolExclusion(
      resolved.find((r) => r.route.operationId === operationId)!,
      widgets.manifest,
      { authBrick: "key-brick", keyRoles: ["member", "admin"] },
    );

  test("each excluded kind, wildcard, tool: false and a route outside the guard is not a tool; the eligible ones are", () => {
    expect(why("list_widgets")).toBeUndefined();
    expect(why("create_widget")).toBeUndefined();
    expect(why("delete_widget")).toBe("declared tool: false");
    for (const kind of ["operator", "owner", "auth", "webhook", "public", "self"]) expect(why(`widget_${kind}`), kind).toBe(`exempt (${kind})`);
    expect(why("widget_lib")).toBe("a wildcard route");
    expect(why("widget_status")).toBe("not behind the brick's workspace guard");
    expect(why("widget_login")).toBe("exempt (auth)");
  });

  test("a route whose permission no API key can hold (none of the authenticator's keyRoles is a default role) is not a tool", () => {
    expect(why("purge_widgets")).toBe("no API key can hold permission widgets.purge");
    expect(why("list_purged_widgets")).toBe("no API key can hold permission widgets.purge");
    const of = (id: string) => resolved.find((r) => r.route.operationId === id)!;
    // An authenticator whose keys can be owners: the owner-only routes are tools.
    expect(declaredToolExclusion(of("purge_widgets"), widgets.manifest, { authBrick: "key-brick", keyRoles: ["owner"] })).toBeUndefined();
    // No keyRoles declared: no route that checks a permission is a tool (fail closed); one that checks none still is.
    expect(declaredToolExclusion(of("create_widget"), widgets.manifest, { authBrick: "key-brick" })).toBe("no API key can hold permission widgets.write");
    expect(declaredToolExclusion(of("list_widgets"), widgets.manifest, { authBrick: "key-brick" })).toBeUndefined();
  });

  test("a write naming no declared permission, an internal path and the authenticator brick's routes are not tools", () => {
    const write = { ...resolved.find((r) => r.route.operationId === "create_widget")! };
    expect(declaredToolExclusion({ ...write, route: { ...write.route, permission: undefined } }, widgets.manifest)).toBe("a write that names no permission");
    expect(declaredToolExclusion({ ...write, route: { ...write.route, permission: "widgets.nope" } }, widgets.manifest)).toBe(
      "permission widgets.nope is not declared",
    );
    expect(declaredToolExclusion({ ...write, openApiPath: "/api/platform/widgets" }, widgets.manifest)).toBe("an internal path");
    // An exemption listed in permissionExempt counts even when the declaration forgot to say so.
    const listed = { ...widgets.manifest, permissionExempt: [exempt("POST", "/widgets", "public")] } as Manifest;
    expect(declaredToolExclusion({ ...write, route: { ...write.route } }, listed)).toBe("listed in permissionExempt");
    const keyResolved = resolveDeclaredRoutes("key-brick", keys.manifest);
    for (const r of keyResolved) expect(declaredToolExclusion(r, keys.manifest, { authBrick: "key-brick" })).toBe("the brick authenticates MCP callers");
  });

  test("assembled: mcp-tools.json lists the eligible declared routes and the entity routes only, with an idempotencyKey argument where declared", () => {
    const result = assemble({ project: "widgets-app", bricks: BRICKS }, app);
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    if (!result.ok) return;
    const tools = JSON.parse(result.files["mcp-tools.json"]!).tools as Array<Record<string, any>>;
    expect(tools.map((t) => `${t.name} ${t.method} ${t.path}`)).toEqual(["create_widget POST /api/widgets", "list_widgets GET /api/widgets"]);
    const create = tools[0]!;
    expect(create).toMatchObject({ brick: "widget-brick", body: "required", idempotencyKey: "optional", readOnly: false });
    expect(create.inputSchema.properties.idempotencyKey).toMatchObject({ type: "string", minLength: 1, maxLength: 200 });
    expect(create.inputSchema.required).toEqual(["body"]);
    expect(tools[1]).toMatchObject({ queryParams: ["limit"], readOnly: true });
    expect(tools[1]!.idempotencyKey).toBeUndefined();
    expect(tools[1]!.inputSchema.properties.idempotencyKey).toBeUndefined();
  });

  test("the derivation reads the Idempotency-Key from the operation, never from a parameter of that name", () => {
    const spec = generateOpenApiSpec({ project: "p", bricks: BRICKS } as never, app);
    const routes = [{ method: "POST", path: "/api/widgets" }];
    const tool = deriveMcpTools(spec, { routes }).tools[0]!;
    expect(tool.idempotencyKey).toBe("optional");
    const required = structuredClone(spec);
    (required.paths["/api/widgets"] as Record<string, any>).post["x-px-idempotency-key"] = "required";
    expect(deriveMcpTools(required, { routes }).tools[0]!.inputSchema.required).toEqual(["body", "idempotencyKey"]);
  });
});
