import { finishMcpTools, isDeniedMcpPath, mcpToolName } from "@tangebricks/sdk";
import type { AppMcpTool, AppMcpToolSet } from "@tangebricks/sdk";
import type { OpenApiSpec } from "./openapi.ts";
import type { BrickManifestFile } from "./schemas.ts";
import { resolveDeclaredRoutes } from "./declared-routes.ts";
import type { ResolvedRoute } from "./declared-routes.ts";

// Story 3.8: the tools of an assembled app's MCP server (`/mcp`), derived from the app's own OpenAPI document at assembly
// and written to `mcp-tools.json` beside `openapi.json`. A pure function: the same document gives the same bytes.
//
// One tool per real route an API key can call: the assembler passes the routes it knows are mounted behind the workspace
// guard and the API-key identity (the declared entities' CRUD routes, and story 6.11's eligible declared brick routes,
// `declaredToolRoutes`), and the operation's security must name the workspace header too. A brick-level placeholder
// operation of the OpenAPI document is never a tool. Never a tool either:
//   - an operation outside the workspace-guarded routes (sign-in, workspace management, webhook ingress: a key is
//     ignored there);
//   - a path under an internal prefix (MCP_TOOL_DENYLIST), whatever the document says;
//   - a route a brick declares exempt from permission checks (`permissionExempt`, any kind: operator, owner, auth,
//     webhook, public, self);
//   - a route of the brick that authenticates the MCP caller (key management never accepts a key).
// The input schema has the path parameters, the query parameters, when the operation takes one `body` (the request
// body schema, its component references resolved) and, when the route reads an Idempotency-Key header,
// `idempotencyKey`. The workspace header is never an argument: the key decides the workspace.

// Story 4.17: the denylist lives in the sdk, which derives the entity tools when the app starts.
export { MCP_TOOL_DENYLIST, isDeniedMcpPath } from "@tangebricks/sdk";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

export interface DeriveMcpToolsOptions {
  /**
   * The app's real routes a key can call: `{ method, path }` (`{param}` or `:param`), each one actually mounted, behind
   * the workspace guard and the API-key identity. Only an operation listed here can be a tool, so a brick-level
   * placeholder in the OpenAPI document (`GET`/`POST /api/<prefix>`) never is. With no list, there are no tools.
   */
  routes?: ReadonlyArray<{ method: string; path: string }>;
  /** Bricks whose operations are never tools (the brick that authenticates MCP callers). */
  excludeBricks?: readonly string[];
  /**
   * Routes exempt from permission checks (every `permissionExempt` kind), `{ method, path }` with the full path (`:param`
   * or `{param}`); method "ALL" is every method.
   */
  exemptRoutes?: ReadonlyArray<{ method: string; path: string }>;
}

/**
 * Story 6.11: why a declared brick route is not a tool, or undefined when it is one. Fail closed: a route is a tool only
 * when every rule holds.
 */
export function declaredToolExclusion(
  resolved: ResolvedRoute,
  manifest: BrickManifestFile,
  options: { authBrick?: string; keyRoles?: readonly string[] } = {},
): string | undefined {
  const { route } = resolved;
  if (options.authBrick !== undefined && resolved.brick === options.authBrick) return "the brick authenticates MCP callers";
  if (route.tool === false) return "declared tool: false";
  if (route.method === "ALL" || route.path.includes("*")) return "a wildcard route";
  if (route.exempt !== undefined) return `exempt (${route.exempt})`;
  if ((manifest.permissionExempt ?? []).some((e) => (e.method === "ALL" || e.method === route.method) && e.path === route.path))
    return "listed in permissionExempt";
  if (!resolved.workspaceGuarded) return "not behind the brick's workspace guard";
  if (isDeniedMcpPath(resolved.openApiPath)) return "an internal path";
  if (route.method !== "GET") {
    if (route.permission === undefined) return "a write that names no permission";
    if (!(manifest.permissions ?? []).some((p) => p.id === route.permission)) return `permission ${route.permission} is not declared`;
  }
  // A key acts with its own role and is never granted more than the permission's default roles: a permission none of the
  // key roles holds by default would refuse every call.
  if (route.permission !== undefined) {
    const declared = (manifest.permissions ?? []).find((p) => p.id === route.permission);
    const keyRoles = options.keyRoles ?? [];
    if (!declared) return `permission ${route.permission} is not declared`;
    if (!declared.defaultRoles.some((role) => keyRoles.includes(role))) return `no API key can hold permission ${route.permission}`;
  }
  return undefined;
}

/** Story 6.11: every declared brick route that is a tool, as `{ method, path }` (`{param}` paths), in manifest order. */
export function declaredToolRoutes(
  bricks: ReadonlyArray<{ id: string; manifest: BrickManifestFile }>,
  options: { authBrick?: string; keyRoles?: readonly string[] } = {},
): Array<{ method: string; path: string }> {
  return bricks.flatMap((b) =>
    resolveDeclaredRoutes(b.id, b.manifest)
      .filter((r) => declaredToolExclusion(r, b.manifest, options) === undefined)
      .map((r) => ({ method: r.route.method, path: r.openApiPath })),
  );
}

const normalisePath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}").replace(/\/+$/, "");

function resolveRefs(value: unknown, schemas: Record<string, unknown>, depth = 0): unknown {
  if (depth > 20) return {};
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, schemas, depth + 1));
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  if (typeof record.$ref === "string") {
    const name = /^#\/components\/schemas\/(.+)$/.exec(record.$ref)?.[1];
    return name && schemas[name] !== undefined ? resolveRefs(schemas[name], schemas, depth + 1) : {};
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) out[key] = resolveRefs(record[key], schemas, depth + 1);
  return out;
}

/** A body schema without the `null` of an optional field (`type: [t, "null"]`): a tool leaves such a field out. */
function withoutNull(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNull);
  if (typeof value !== "object" || value === null) return value;
  const out = Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withoutNull(entry)]));
  if (!Array.isArray(out.type) || out.type.length !== 2 || out.type[1] !== "null") return out;
  return { ...out, type: out.type[0] as unknown, ...(Array.isArray(out.enum) ? { enum: out.enum.filter((v) => v !== null) } : {}) };
}

function workspaceGuarded(operation: Record<string, unknown>): boolean {
  const security = operation.security;
  return Array.isArray(security) && security.some((s) => typeof s === "object" && s !== null && "BearerAuth" in s && "WorkspaceHeader" in s);
}

/** The MCP tools of an app, from its OpenAPI document. Sorted by name; a name used twice gets a numeric suffix. */
export function deriveMcpTools(spec: OpenApiSpec, options: DeriveMcpToolsOptions = {}): AppMcpToolSet {
  const exclude = new Set(options.excludeBricks ?? []);
  const real = new Set((options.routes ?? []).map((r) => `${r.method.toUpperCase()} ${normalisePath(r.path)}`));
  const exempt = (options.exemptRoutes ?? []).map((r) => ({ method: r.method.toUpperCase(), path: normalisePath(r.path) }));
  const schemas = (spec.components?.schemas ?? {}) as Record<string, unknown>;
  const tools: AppMcpTool[] = [];
  for (const path of Object.keys(spec.paths).sort()) {
    if (isDeniedMcpPath(path)) continue;
    const item = spec.paths[path] as Record<string, unknown>;
    for (const method of METHODS) {
      const operation = item[method] as Record<string, unknown> | undefined;
      if (!operation || typeof operation !== "object") continue;
      const upper = method.toUpperCase() as AppMcpTool["method"];
      if (!real.has(`${upper} ${normalisePath(path)}`)) continue;
      if (!workspaceGuarded(operation)) continue;
      const brick = typeof operation["x-px-brick"] === "string" ? operation["x-px-brick"] : undefined;
      if (brick && exclude.has(brick)) continue;
      if (exempt.some((r) => (r.method === "ALL" || r.method === upper) && r.path === normalisePath(path))) continue;

      const parameters = Array.isArray(operation.parameters) ? (operation.parameters as Array<Record<string, unknown>>) : [];
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      const pathParams: string[] = [];
      const queryParams: string[] = [];
      for (const param of parameters) {
        const name = typeof param.name === "string" ? param.name : "";
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || name === "body" || name === "idempotencyKey") continue;
        if (param.in === "path") pathParams.push(name);
        else if (param.in === "query") queryParams.push(name);
        else continue; // headers (the workspace header among them) are never arguments
        properties[name] = {
          ...(resolveRefs(param.schema ?? { type: "string" }, schemas) as Record<string, unknown>),
          ...(typeof param.description === "string" ? { description: param.description } : {}),
        };
        if (param.in === "path" || param.required === true) required.push(name);
      }
      const requestBody = operation.requestBody as { required?: boolean; content?: Record<string, { schema?: unknown }> } | undefined;
      const bodySchema = requestBody?.content?.["application/json"]?.schema;
      const body: AppMcpTool["body"] = bodySchema === undefined ? "none" : requestBody?.required === true ? "required" : "optional";
      if (body !== "none") {
        properties.body = { ...(withoutNull(resolveRefs(bodySchema, schemas)) as Record<string, unknown>), description: "The JSON request body" };
        if (body === "required") required.push("body");
      }
      // Story 6.11: a route that reads an Idempotency-Key header takes it as an argument (sent as that header only).
      const idempotency = operation["x-px-idempotency-key"];
      const idempotencyKey = idempotency === "optional" || idempotency === "required" ? idempotency : undefined;
      if (idempotencyKey) {
        properties.idempotencyKey = {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Sent as the Idempotency-Key header: a retry with the same key answers what the first call did",
        };
        if (idempotencyKey === "required") required.push("idempotencyKey");
      }
      const summary = typeof operation.summary === "string" ? operation.summary : `${upper} ${path}`;
      tools.push({
        name: mcpToolName(method, path, operation.operationId),
        title: summary,
        description: `${summary}. Calls ${upper} ${path} with your API key and answers the route's HTTP status and JSON body.`,
        method: upper,
        path,
        pathParams,
        queryParams,
        body,
        readOnly: upper === "GET",
        ...(idempotencyKey ? { idempotencyKey } : {}),
        ...(brick ? { brick } : {}),
        inputSchema: {
          type: "object",
          properties,
          ...(required.length > 0 ? { required: [...new Set(required)] } : {}),
          additionalProperties: false,
        },
      });
    }
  }
  return finishMcpTools(tools);
}
