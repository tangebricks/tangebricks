// Story 3.8: when the assembler mounts the app's MCP server, and the tools it derives from the app's OpenAPI document.
import { describe, expect, test } from "vitest";
import { assemble, generateOpenApiSpec } from "../src/index.ts";
import type { Catalog } from "../src/index.ts";
import { MCP_TOOL_DENYLIST, deriveMcpTools, isDeniedMcpPath } from "../src/mcp-tools.ts";
import { catalog } from "../catalog.generated.ts";
import { withEntityTools } from "@tangebricks/sdk";
import type { AppMcpToolSet } from "@tangebricks/sdk";
import referencePreset from "../../../presets/reference-ai-saas.blueprint.json" with { type: "json" };

type Manifest = Catalog["bricks"][string]["manifest"];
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
const catalogOf = (...bricks: Array<Catalog["bricks"][string]>): Catalog => ({ bricks: Object.fromEntries(bricks.map((b) => [b.manifest.id, b])) });

const guard = brick("guard-brick", {
  provides: ["workspace-context"],
  worker: { package: "@x/guard-brick", guard: { export: "wsGuard", capability: "workspace-context" }, routes: [] },
});
const keys = brick("key-brick", {
  provides: ["api-key-auth"],
  requires: ["workspace-context"],
  routePrefixes: ["keys"],
  worker: {
    package: "@x/key-brick",
    identityAlternative: { export: "keyIdentity" },
    mcpAuthenticator: { export: "keyMcpAuth", auditWith: "audit-logging.recorder" },
    routes: [{ factory: "createKeyRoutes", mountAt: "/api", options: {}, guardWith: "workspace-context", guardPaths: ["/api/keys", "/api/keys/*"] }],
  },
});
const audit = brick("audit-brick", {
  provides: ["audit-logging"],
  worker: { package: "@x/audit-brick", capabilityExports: { "audit-logging": ["recorder"] }, routes: [] },
});
const things = brick("things-brick", {
  requires: ["workspace-context"],
  routePrefixes: ["things", "meters"],
  permissionExempt: [{ method: "POST", path: "/meters", reason: "operators only define meters", guard: "platformOperatorRefusal", kind: "operator" }],
  worker: {
    package: "@x/things-brick",
    routes: [{ factory: "createThings", mountAt: "/api", options: {}, guardWith: "workspace-context", guardPaths: ["/api/things/*", "/api/meters"] }],
  },
});
// Serves the declared entities, behind the workspace guard: its CRUD routes are the real routes tools are made from.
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
const ENTITIES = [{ name: "notes", fields: [{ name: "title", type: "text", required: true }] }];

describe("mounting the app's MCP server (story 3.8)", () => {
  test("mounted with a key authenticator and its audit provider: /mcp in the entry, mcp-tools.json, the limiter's table", () => {
    const c = catalogOf(guard, keys, audit, things, records);
    const result = assemble(
      { project: "mcp-app", bricks: ["guard-brick", "key-brick", "audit-brick", "things-brick", "records-brick"], entities: ENTITIES },
      c,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const entry = result.files["src/index.ts"]!;
    expect(entry).toContain('import { createAppMcpHandler, createHttpGuard, handleRequestError, requestIds, withEntityTools } from "@tangebricks/sdk";');
    // Story 4.28: the request-ID middleware is the first thing registered, before /mcp and every brick route.
    const first = entry.indexOf('app.use("*", requestIds());');
    expect(first).toBeGreaterThan(entry.indexOf("const app = new Hono();"));
    expect(first).toBeLessThan(entry.indexOf('app.all("/mcp"'));
    expect(first).toBeLessThan(entry.indexOf('app.get("/openapi.json"'));
    expect(entry.match(/^app\.(use|get|all|post|route|onError)\(/gm)?.[0]).toBe("app.use(");
    expect(entry).toContain("app.onError(handleRequestError);");
    expect(entry).toContain('import { recorder } from "@x/audit-brick";');
    expect(entry).toContain('import { createKeyRoutes, keyIdentity, keyMcpAuth } from "@x/key-brick";');
    expect(entry).toContain('import mcpTools from "../mcp-tools.json";');
    // Story 4.17: the entity tools are derived from entities.json when the app starts.
    expect(entry).toContain(
      'app.all("/mcp", createAppMcpHandler({ tools: withEntityTools(mcpTools as never, entities), authenticate: keyMcpAuth, audit: recorder,',
    );
    // Before the API guards: /mcp is not under /api, and it is its own route.
    expect(entry.indexOf('app.all("/mcp"')).toBeLessThan(entry.indexOf("createHttpGuard({"));
    expect(Object.keys(result.files).some((f) => f.endsWith("px_rate_limits.sql"))).toBe(true);
    const file = JSON.parse(result.files["mcp-tools.json"]!) as AppMcpToolSet;
    expect(file.version).toBe(1);
    // Story 4.17: the file lists the brick tools (none here) and says where the entity tools come from.
    expect(file.tools).toEqual([]);
    expect(file.entityTools).toEqual({ mount: "/api", brick: "records-brick", collection: true, item: true });
    const tools = withEntityTools(file, JSON.parse(result.files["src/entities.json"]!));
    // Story 15.11: a table's list tool takes the route's paging, and a caller that sends neither still may.
    for (const tool of tools.tools.filter((t) => t.method === "GET" && t.pathParams.length === 0 && !file.tools.some((f) => f.name === t.name))) {
      expect(tool.queryParams, tool.name).toEqual(["limit", "offset"]);
      expect(tool.inputSchema.required ?? [], tool.name).toEqual([]);
    }
    // Only the declared entity's real CRUD routes: never a brick-level placeholder (GET/POST /api/things, /api/meters),
    // never the key brick's own routes.
    expect(tools.tools.map((t) => `${t.method} ${t.path}`)).toEqual([
      "POST /api/notes",
      "DELETE /api/notes/{id}",
      "GET /api/notes/{id}",
      "GET /api/notes",
      "PATCH /api/notes/{id}",
    ]);
    expect(new Set(tools.tools.map((t) => t.name)).size).toBe(tools.tools.length);
    expect(result.warnings ?? []).toEqual([]);
    // Deterministic: the same inputs, in another order, give the same bytes.
    const again = assemble({ project: "mcp-app", bricks: ["records-brick", "things-brick", "audit-brick", "key-brick", "guard-brick"], entities: ENTITIES }, c);
    expect(again.ok && JSON.stringify(again.files)).toBe(JSON.stringify(result.files));
  });

  test("no audit provider: nothing mounted, and the warning says why and what to enable", () => {
    const result = assemble({ project: "mcp-app", bricks: ["guard-brick", "key-brick", "things-brick"] }, catalogOf(guard, keys, audit, things));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files["mcp-tools.json"]).toBeUndefined();
    expect(result.files["src/index.ts"]).not.toContain("/mcp");
    expect(result.warnings).toEqual([
      'mcp: /mcp is not mounted: key-brick can authenticate MCP callers, but every tool call must be audited and no enabled first-party brick provides "audit-logging" (recorder) (enable one of: audit-brick)',
    ]);
  });

  test("no authenticator: nothing mounted and nothing said; two authenticators: refused", () => {
    const plain = assemble({ project: "mcp-app", bricks: ["guard-brick", "audit-brick", "things-brick"] }, catalogOf(guard, keys, audit, things));
    expect(plain.ok && plain.files["mcp-tools.json"]).toBe(undefined);
    expect(plain.ok && plain.warnings).toBe(undefined);
    const keys2 = brick("key-brick-2", {
      worker: { package: "@x/key-brick-2", mcpAuthenticator: { export: "otherAuth", auditWith: "audit-logging.recorder" }, routes: [] },
    });
    const two = assemble({ project: "mcp-app", bricks: ["guard-brick", "key-brick", "key-brick-2", "audit-brick"] }, catalogOf(guard, keys, keys2, audit));
    expect(two.ok).toBe(false);
    expect(!two.ok && two.errors.join("\n")).toContain("both authenticate MCP callers");
  });

  test("an audit provider that is not first-party is not used", () => {
    const untrusted = brick("audit-brick", {
      provides: ["audit-logging"],
      trust: "untrusted",
      isolation: "dispatch",
      worker: { package: "@x/audit-brick", capabilityExports: { "audit-logging": ["recorder"] }, routes: [] },
    });
    const result = assemble({ project: "mcp-app", bricks: ["guard-brick", "key-brick", "audit-brick"] }, catalogOf(guard, keys, untrusted));
    expect(result.ok && result.files["mcp-tools.json"]).toBe(undefined);
    expect(result.ok && result.warnings?.[0]).toMatch(/^mcp: \/mcp is not mounted/);
  });

  test("the reference template mounts /mcp: its entity and its bricks' eligible declared routes are tools, internal routes are not", () => {
    const result = assemble(referencePreset, catalog);
    expect(result.ok, result.ok ? "" : result.errors.join("; ")).toBe(true);
    if (!result.ok) return;
    // Story 4.17: the brick tools of mcp-tools.json and the entity tools of entities.json, as the app serves them.
    const tools = withEntityTools(JSON.parse(result.files["mcp-tools.json"]!) as AppMcpToolSet, JSON.parse(result.files["src/entities.json"]!)).tools;
    // The entity's five working routes, and (story 6.11) the routes subscription-plans, metered-usage and
    // edge-traffic-armor declare behind their workspace guard: no brick-level placeholder, no webhook prefix
    // (/api/payments, /api/message-webhooks), nothing that is not mounted behind the workspace guard and the key identity.
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_ip_rule",
      "cancel_subscription",
      "change_subscription",
      "create_sample_usage_entries",
      "delete_sample_usage_entries",
      "get_current_subscription",
      "get_sample_usage_entries",
      "get_usage_summary",
      "list_armor_incidents",
      "list_ip_rules",
      "list_meters",
      "list_sample_usage_entries",
      "record_usage_event",
      "remove_ip_rule",
      "start_recurring_subscription",
      "start_subscription_checkout",
      "update_sample_usage_entries",
    ]);
    for (const t of tools) {
      expect(isDeniedMcpPath(t.path), t.path).toBe(false);
      expect(t.path).not.toMatch(/^\/api\/(api-keys|workspaces|auth|platform)(\/|$)/);
    }
    // Never an operator, webhook, key-management or auth route, nor the public plan list (no workspace guard there).
    const routes = tools.map((t) => `${t.method} ${t.path}`);
    for (const never of ["POST /api/plans", "GET /api/plans", "POST /api/plans/webhook", "POST /api/meters", "GET /api/api-keys", "POST /api/api-keys"])
      expect(routes, never).not.toContain(never);
    expect(tools.find((t) => t.name === "record_usage_event")).toMatchObject({ brick: "metered-usage", idempotencyKey: "optional", readOnly: false });
  });
});

describe("deriving the tools from an OpenAPI document (story 3.8)", () => {
  const spec = generateOpenApiSpec(
    {
      project: "p",
      bricks: ["multi-workspace", "dynamic-entities"],
      entities: [{ name: "notes", fields: [{ name: "title", type: "text", required: true }] }],
    } as never,
    catalog,
  );

  const ROUTES = [
    { method: "GET", path: "/api/notes" },
    { method: "POST", path: "/api/notes" },
    { method: "GET", path: "/api/notes/:id" },
    { method: "PATCH", path: "/api/notes/{id}" },
    { method: "DELETE", path: "/api/notes/{id}" },
  ];

  test("one tool per real, workspace-guarded route: path params and body as arguments, never the workspace header", () => {
    const { tools } = deriveMcpTools(spec, { routes: ROUTES });
    expect(tools).toHaveLength(5);
    // Without the list of real routes, no operation (placeholders included) is a tool.
    expect(deriveMcpTools(spec).tools).toEqual([]);
    const create = tools.find((t) => t.name === "create_notes")!;
    expect(create).toMatchObject({ method: "POST", path: "/api/notes", body: "required", readOnly: false, pathParams: [], queryParams: [] });
    expect(create.inputSchema).toEqual({
      type: "object",
      properties: {
        body: {
          type: "object",
          properties: { title: { type: "string", maxLength: expect.any(Number) } },
          required: ["title"],
          description: "The JSON request body",
        },
      },
      required: ["body"],
      additionalProperties: false,
    });
    const get = tools.find((t) => t.name === "get_notes")!;
    expect(get).toMatchObject({ method: "GET", path: "/api/notes/{id}", pathParams: ["id"], body: "none", readOnly: true });
    expect(JSON.stringify(get.inputSchema)).not.toMatch(/X-Workspace-Id/i);
    // /api/workspaces has no workspace guard (a key is not accepted there): not a tool.
    expect(tools.some((t) => t.path.startsWith("/api/workspaces"))).toBe(false);
    expect(JSON.stringify(deriveMcpTools(spec, { routes: ROUTES }))).toBe(JSON.stringify(deriveMcpTools(spec, { routes: ROUTES })));
    // Exempt routes (any declared kind, story 6.11) are excluded even when listed.
    expect(deriveMcpTools(spec, { routes: ROUTES, exemptRoutes: [{ method: "POST", path: "/api/notes" }] }).tools.some((t) => t.name === "create_notes")).toBe(
      false,
    );
  });

  test("the denylist holds every internal prefix, matched on whole segments", () => {
    for (const p of [
      "/api/auth",
      "/api/auth/sign-in/email",
      "/api/platform/workspaces",
      "/api/message-outbox",
      "/__px/workflow-runs",
      "/poc/x",
      "/mcp",
      "/platform",
    ])
      expect(isDeniedMcpPath(p), p).toBe(true);
    for (const p of ["/api/authors", "/api/notes", "/mcpx", "/api/platforms"]) expect(isDeniedMcpPath(p), p).toBe(false);
    expect(MCP_TOOL_DENYLIST).toContain("/api/mcp");
    const doc = {
      ...spec,
      paths: {
        ...spec.paths,
        "/api/auth/thing": { post: { operationId: "auth_thing", security: [{ BearerAuth: [], WorkspaceHeader: [] }] } },
        "/poc/x": { get: { operationId: "poc_x", security: [{ BearerAuth: [], WorkspaceHeader: [] }] } },
      },
    };
    const listed = [...ROUTES, { method: "POST", path: "/api/auth/thing" }, { method: "GET", path: "/poc/x" }];
    expect(deriveMcpTools(doc as never, { routes: listed }).tools.some((t) => t.name === "auth_thing" || t.name === "poc_x")).toBe(false);
  });

  test("a name the document cannot give is built from the method and path; a name used twice gets the first free suffix, never a name another tool has", () => {
    const doc = {
      openapi: "3.1.0",
      info: { title: "x", version: "0" },
      components: { schemas: {}, securitySchemes: {} },
      paths: {
        "/api/a/{id}": {
          get: { operationId: "bad name!", security: [{ BearerAuth: [], WorkspaceHeader: [] }], parameters: [{ name: "id", in: "path", required: true }] },
        },
        "/api/b": { get: { operationId: "same", security: [{ BearerAuth: [], WorkspaceHeader: [] }] } },
        "/api/c": { get: { operationId: "same", security: [{ BearerAuth: [], WorkspaceHeader: [] }] } },
        // Already named "same_2": the duplicate must take the next free suffix, never collide with it.
        "/api/d": { get: { operationId: "same_2", security: [{ BearerAuth: [], WorkspaceHeader: [] }] } },
      },
    };
    const routes = ["/api/a/{id}", "/api/b", "/api/c", "/api/d"].map((path) => ({ method: "GET", path }));
    const names = deriveMcpTools(doc as never, { routes }).tools.map((t) => t.name);
    expect(names).toEqual(["get_api_a_id", "same", "same_3", "same_2"]);
    expect(new Set(names).size).toBe(names.length);
  });
});
