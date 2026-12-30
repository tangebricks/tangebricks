// Story 4.17: an assembled app's entity tools, derived from its declared entities (src/entities.json) when the app starts.
//
// `mcp-tools.json` holds the brick tools only (derived at assembly from the app's OpenAPI document). The entity tools
// are made here from the same declarations the entity routes serve, so a table added to entities.json after assembly is
// a tool as soon as the app starts again: `withEntityTools(mcpTools, entities, config)` in the generated entry. They are
// the tools the assembler made from the document before (same names, titles, arguments and schemas, keys sorted), and a
// test holds the two derivations equal for every preset. The assembler reuses `entityFieldJsonSchema`, `mcpToolName`,
// `isDeniedMcpPath` and `finishMcpTools`, so the rules live once.
import type { AppMcpTool, AppMcpToolSet } from "./app-mcp.ts";
import { parseEntities } from "./entities.ts";
import type { Entity, EntityField } from "./entities.ts";

/** Internal path prefixes that are never tools (matched on whole segments). */
export const MCP_TOOL_DENYLIST: readonly string[] = Object.freeze([
  "/api/auth",
  "/api/platform",
  "/api/message-outbox",
  "/api/mcp",
  "/platform",
  "/__px",
  "/poc",
  "/mcp",
]);

const underPrefix = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** Whether a path is internal and never a tool. */
export function isDeniedMcpPath(path: string): boolean {
  return MCP_TOOL_DENYLIST.some((prefix) => underPrefix(path, prefix));
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/** A tool's name: its operationId when that is a valid tool name, else one made from the method and path. */
export function mcpToolName(method: string, path: string, operationId: unknown): string {
  if (typeof operationId === "string" && TOOL_NAME.test(operationId)) return operationId;
  const fromPath = `${method}_${path}`
    .replace(/[{}]/g, "")
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/_$/, "");
  return fromPath.slice(0, 128);
}

/** Sorts tools by name (then path); a name taken already gets the first free numeric suffix. */
export function finishMcpTools(tools: AppMcpTool[]): AppMcpToolSet {
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const taken = new Set(tools.map((t) => t.name));
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) {
      let n = 2;
      while (taken.has(`${tool.name.slice(0, 120)}_${n}`)) n += 1;
      tool.name = `${tool.name.slice(0, 120)}_${n}`;
      taken.add(tool.name);
    }
    seen.add(tool.name);
  }
  if (new Set(tools.map((t) => t.name)).size !== tools.length) throw new Error("mcp-tools: two tools have the same name");
  return { version: 1, tools };
}

/** A field's JSON Schema (as the app's OpenAPI document and its MCP tools describe it). Accepts loose field shapes too. */
export function entityFieldJsonSchema(field: EntityField | { type: string }): Record<string, unknown> {
  const f = field as {
    type: string;
    maxLength?: unknown;
    min?: unknown;
    max?: unknown;
    values?: unknown;
    relation?: unknown;
    target?: unknown;
    currencies?: unknown;
  };
  switch (f.type) {
    case "text":
    case "string":
    case "longtext":
      return { type: "string", ...(typeof f.maxLength === "number" ? { maxLength: f.maxLength } : {}) };
    case "number":
    case "integer":
      return {
        type: "integer",
        ...(typeof f.min === "number" ? { minimum: f.min } : {}),
        ...(typeof f.max === "number" ? { maximum: f.max } : {}),
      };
    case "boolean":
      return { type: "boolean" };
    case "datetime":
      return { type: "string", format: "date-time" };
    case "json":
      return { type: "object", additionalProperties: true };
    case "enum":
      return { type: "string", enum: Array.isArray(f.values) ? [...(f.values as unknown[])] : [] };
    case "relation": {
      const target = typeof f.relation === "string" ? f.relation : f.target;
      return {
        type: "string",
        format: "uuid",
        description: typeof target === "string" ? `Relation to ${target}: the id of a ${target} in the same workspace` : "Relation identifier",
        // Story 1.32: the target entity, machine-readable (an OpenAPI vendor extension), so a client that has only the
        // document can create the target row first.
        ...(typeof target === "string" ? { "x-relation": target } : {}),
      };
    }
    case "date":
      return { type: "string", format: "date" };
    case "money":
      return {
        type: "object",
        description: "An amount in minor units (1999 for 19.99) and its currency",
        properties: {
          amount: { type: "integer" },
          currency: { type: "string", enum: Array.isArray(f.currencies) ? [...(f.currencies as unknown[])] : [] },
        },
        required: ["amount", "currency"],
        additionalProperties: false,
      };
    default:
      return { type: "string" };
  }
}

/** The query parameters of a table's list route. */
export const ENTITY_LIST_QUERY: ReadonlyArray<{ name: string; schema: Record<string, unknown>; description: string }> = [
  { name: "limit", schema: { maximum: 100, minimum: 1, type: "integer" }, description: "How many records to answer (50 when left out)" },
  { name: "offset", schema: { maximum: 1_000_000, minimum: 0, type: "integer" }, description: "How many records to skip, newest first" },
];

/** Where the entity routes are and which of them an API key reaches (decided at assembly from the guard paths). */
export interface EntityToolsConfig {
  /** The mount of the entity routes, without a trailing slash ("/api"). */
  mount: string;
  /** The brick that serves them. */
  brick?: string;
  /** Whether `<mount>/<entity>` (list, create) is behind the workspace guard and the API-key identity. */
  collection: boolean;
  /** Whether `<mount>/<entity>/{id}` (get, update, delete) is. */
  item: boolean;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) if (record[key] !== undefined) out[key] = sortKeys(record[key]);
  return out;
}

/** The entity tools of an app: list and create on each collection, get, update and delete on each item. Unsorted. */
export function entityMcpTools(entities: readonly Entity[], config: EntityToolsConfig): AppMcpTool[] {
  const mount = config.mount.replace(/\/+$/, "");
  const tools: AppMcpTool[] = [];
  for (const entity of entities) {
    const collection = `${mount}/${entity.name}`;
    const item = `${collection}/{id}`;
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const field of entity.fields) {
      properties[field.name] = entityFieldJsonSchema(field);
      if (field.required) required.push(field.name);
    }
    const create = sortKeys({ type: "object", properties, ...(required.length > 0 ? { required } : {}) }) as Record<string, unknown>;
    const update = sortKeys({ type: "object", properties }) as Record<string, unknown>;
    const idArg = { type: "string", description: `${entity.name} record ID` };
    const tool = (
      operationId: string,
      summary: string,
      method: AppMcpTool["method"],
      path: string,
      args: { id?: boolean; list?: boolean; body?: Record<string, unknown> },
    ): AppMcpTool => {
      const props: Record<string, unknown> = {};
      const req: string[] = [];
      if (args.id) {
        props.id = { ...idArg };
        req.push("id");
      }
      if (args.list) for (const q of ENTITY_LIST_QUERY) props[q.name] = { ...q.schema, description: q.description };
      if (args.body) {
        props.body = { ...args.body, description: "The JSON request body" };
        req.push("body");
      }
      return {
        name: mcpToolName(method.toLowerCase(), path, operationId),
        title: summary,
        description: `${summary}. Calls ${method} ${path} with your API key and answers the route's HTTP status and JSON body.`,
        method,
        path,
        pathParams: args.id ? ["id"] : [],
        queryParams: args.list ? ENTITY_LIST_QUERY.map((q) => q.name) : [],
        body: args.body ? "required" : "none",
        readOnly: method === "GET",
        ...(config.brick ? { brick: config.brick } : {}),
        inputSchema: { type: "object", properties: props, ...(req.length > 0 ? { required: req } : {}), additionalProperties: false },
      };
    };
    if (config.collection && !isDeniedMcpPath(collection)) {
      tools.push(tool(`list_${entity.name}`, `List ${entity.name}`, "GET", collection, { list: true }));
      tools.push(tool(`create_${entity.name}`, `Create ${entity.name}`, "POST", collection, { body: create }));
    }
    if (config.item && !isDeniedMcpPath(item)) {
      tools.push(tool(`get_${entity.name}`, `Get ${entity.name} by ID`, "GET", item, { id: true }));
      tools.push(tool(`update_${entity.name}`, `Update ${entity.name}`, "PATCH", item, { id: true, body: update }));
      tools.push(tool(`delete_${entity.name}`, `Delete ${entity.name}`, "DELETE", item, { id: true }));
    }
  }
  return tools;
}

/**
 * The app's MCP tools: the brick tools of `mcp-tools.json` and, when it names `entityTools`, one set of entity tools per
 * declared entity (read from entities.json when the app starts). A declaration that does not parse stops the Worker
 * from starting, as the entity routes do.
 */
export function withEntityTools(set: AppMcpToolSet, entities: unknown): AppMcpToolSet {
  const brickTools = set.tools.map((t) => ({ ...t }));
  if (!set.entityTools) return finishMcpTools(brickTools);
  const parsed = parseEntities(entities);
  if (!parsed.ok) throw new Error(`invalid entity declaration: ${parsed.errors.join("; ")}`);
  return finishMcpTools([...brickTools, ...entityMcpTools(parsed.entities, set.entityTools)]);
}
