import { generateOpenApiSpec } from "@tangebricks/assembler";
import type { BrickManifestFile } from "@tangebricks/assembler";
import { entityRoutes, sampleValue, updateFieldOf, updatedValue } from "@tangebricks/assembler/openapi-sample";
import type { FieldLike } from "@tangebricks/assembler/openapi-sample";
import { EntityDefinitionSchema, toSdkEntity } from "@tangebricks/blueprint";
import { entityDdl } from "@tangebricks/sdk";
import { API_COPY } from "../../copy/data.ts";
import { takesEntitiesInManifest } from "../../types.ts";
import type { CatalogBrickManifest, EntityDefinition, WorkflowDefinition } from "../../types.ts";
import { affectedWorkflows } from "./fields.ts";
import { DATA_TABLES_BRICK } from "./tables.ts";

// Story 10.10 (EXPERIENCE.md Data, API; R10): what the API tab shows, from the packages that build the app rather than
// a second copy of their rules. The routes are the app's own OpenAPI document (the assembler's generateOpenApiSpec, the
// document the app publishes and its MCP tools are made from), the sample bodies come from the assembler's
// openapi-sample (what the benchmark harness sends), and the SQL is the migration the assembler writes
// (entityDdl of the SDK entity). What uses a table is the Fields tab's own rule (affectedWorkflows).

type Operation = keyof typeof API_COPY.purpose;

export interface TableRoute {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  operation: Operation;
  /** The request as a curl command, with $APP_URL, $TOKEN, $WORKSPACE_ID and $RECORD_ID left for the shell. */
  request: string;
}

export interface TableRoutes {
  routes: TableRoute[];
  /** Whether a brick that serves declared tables is on; when not, the routes are what it will serve. */
  served: boolean;
  /** The SDK refuses the table's declaration, so no routes can be shown for it. */
  refused: boolean;
}

const METHODS = ["get", "post", "patch", "delete"] as const;
const OPERATION_PREFIX: Record<string, Operation> = { list: "list", create: "create", get: "get", update: "update", delete: "delete" };

/** Single quotes for the shell: a ' inside ends the quote, adds an escaped one, and opens it again. */
const shellQuote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * A uuid shown in a request in place of a fresh one: openapi-sample makes a uuid with crypto.randomUUID, which a browser
 * offers only in a secure context (not on a plain-HTTP address), and a sample does not need to be unique.
 */
const SAMPLE_UUID = "00000000-0000-4000-8000-000000000000";
const isPlainUuid = (field: FieldLike) => field.format === "uuid" && typeof field["x-relation"] !== "string";

/** A sample value; a relation gets a placeholder naming the table whose record id it needs. */
function sample(name: string, field: FieldLike): unknown {
  if (isPlainUuid(field)) return SAMPLE_UUID;
  const target = field["x-relation"];
  return sampleValue(field, name, typeof target === "string" ? API_COPY.relationPlaceholder(target) : "");
}

/** A different value for an update (a uuid keeps the sample one, for the same reason). */
function updated(name: string, field: FieldLike): unknown {
  return isPlainUuid(field) ? SAMPLE_UUID : updatedValue(field, sample(name, field));
}

function curl(method: string, url: string, headers: string[], body: Record<string, unknown> | null): string {
  const lines = [`curl -X ${method} "${url}"`, ...headers.map((h) => `-H "${h}"`)];
  if (body) lines.push(`-H "Content-Type: application/json"`, `-d ${shellQuote(JSON.stringify(body, null, 2))}`);
  return lines.map((line, i) => (i === 0 ? line : `  ${line}`)).join(" \\\n");
}

/**
 * The brick that serves declared tables: the one that is on, else the catalog's Data tables brick. It assumes at most
 * one such brick is on (the catalog has one, dynamic-entities, as the assembler's own lookup assumes); were there two,
 * the first in the blueprint's order would be the one shown.
 */
function servingBrick(
  brickIds: readonly string[],
  catalog: Record<string, CatalogBrickManifest>,
): { id: string; manifest: CatalogBrickManifest; on: boolean } | null {
  const on = brickIds.find((id) => {
    const manifest = catalog[id];
    return manifest ? takesEntitiesInManifest(manifest) : false;
  });
  if (on) return { id: on, manifest: catalog[on]!, on: true };
  const fallback = catalog[DATA_TABLES_BRICK];
  return fallback ? { id: DATA_TABLES_BRICK, manifest: fallback, on: false } : null;
}

/** The SDK's form of a declared table (defaults filled in), or null when the SDK refuses it. */
function sdkEntity(entity: EntityDefinition) {
  try {
    return toSdkEntity(EntityDefinitionSchema.parse(entity));
  } catch {
    return null;
  }
}

/** The table's routes as the app serves them, each with a request to copy. */
export function tableRoutes(entity: EntityDefinition, brickIds: readonly string[], catalog: Record<string, CatalogBrickManifest>): TableRoutes {
  const brick = servingBrick(brickIds, catalog);
  const sdk = sdkEntity(entity);
  if (!brick || !sdk) return { routes: [], served: Boolean(brick?.on), refused: !sdk };
  // Studio's catalog holds the manifest file the assembler reads, without `httpRoutes` (only the table's own routes are kept below).
  const spec = generateOpenApiSpec({ project: "app", identity: "stub", bricks: [brick.id], entities: [sdk] }, [
    { id: brick.id, manifest: brick.manifest as unknown as BrickManifestFile },
  ]);
  const workspaceHeader = spec.components.securitySchemes.WorkspaceHeader?.name;
  const headers = ["Authorization: Bearer $TOKEN", ...(typeof workspaceHeader === "string" ? [`${workspaceHeader}: $WORKSPACE_ID`] : [])];
  // The create body's fields (the update body takes the same), in the order they are declared (the document sorts them).
  const create = entityRoutes(spec).get(entity.name)?.create.properties ?? {};
  const fields = entity.fields.filter((f) => f.name in create).map((f): [string, FieldLike] => [f.name, create[f.name]!]);
  const routes: TableRoute[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      const operation = item[method] as { operationId?: unknown; tags?: unknown } | undefined;
      const id = typeof operation?.operationId === "string" ? operation.operationId : "";
      const tags = Array.isArray(operation?.tags) ? operation.tags : [];
      // Only this table's CRUD operations (the document also lists the brick's own routes).
      if (!operation || !tags.includes(entity.name)) continue;
      const kind = OPERATION_PREFIX[id.slice(0, id.indexOf("_"))];
      if (!kind) continue;
      let body: Record<string, unknown> | null = null;
      if (method === "post") {
        body = Object.fromEntries(fields.map(([name, field]) => [name, sample(name, field)]));
      } else if (method === "patch") {
        const changed = updateFieldOf(fields);
        body = changed ? { [changed[0]]: updated(changed[0], changed[1]) } : {};
      }
      const upper = method.toUpperCase() as TableRoute["method"];
      routes.push({ method: upper, path, operation: kind, request: curl(upper, `$APP_URL${path.replace("{id}", "$RECORD_ID")}`, headers, body) });
    }
  }
  const rank: Operation[] = ["list", "create", "get", "update", "delete"];
  routes.sort((a, b) => rank.indexOf(a.operation) - rank.indexOf(b.operation));
  return { routes, served: brick.on, refused: false };
}

/** The SQL the deploy creates the table with, or null when the SDK refuses the declaration. */
export function tableDdl(entity: EntityDefinition): string | null {
  const sdk = sdkEntity(entity);
  return sdk ? entityDdl(sdk) : null;
}

export interface UsedBy {
  bricks: Array<{ id: string; name: string }>;
  workflows: Array<{ id: string; name: string }>;
}

/** The bricks that are on and serve declared tables, and the workflows whose steps name the table. */
export function tableUsedBy(
  table: string,
  brickIds: readonly string[],
  catalog: Record<string, CatalogBrickManifest>,
  workflows: readonly WorkflowDefinition[],
): UsedBy {
  const bricks = brickIds.flatMap((id) => {
    const manifest = catalog[id];
    return manifest && takesEntitiesInManifest(manifest) ? [{ id, name: manifest.ui?.displayName ?? id }] : [];
  });
  return { bricks, workflows: affectedWorkflows(workflows, table) };
}
