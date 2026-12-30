// Story 4.18: what the generated files of an app say about one declared entity, in one place. The assembler writes them
// for every entity of a blueprint; an app's `npm run add-entity` writes the same for a table added later, so the two
// cannot disagree about a schema, a path or a privacy rule.
import { ENTITY_LIST_QUERY, entityFieldJsonSchema } from "./entity-mcp-tools.ts";
import { tableName } from "./entities.ts";
import type { Entity } from "./entities.ts";

/** Where an app serves its entities, and how they are guarded (from the brick that takes them). */
export interface EntityApiContext {
  /** The prefix the entity routes are mounted at, without a trailing slash (`/api`). */
  mountAt: string;
  /** The brick that serves the entities (its id goes in `x-px-brick`); none for a blueprint without one. */
  brick?: string;
  /** The first tag of every entity operation. */
  tag: string;
  /** Whether the routes need the workspace header (a workspace guard on the brick's routes). */
  workspaceHeader: boolean;
}

/** An entity's name in PascalCase (`time_entries` -> `TimeEntries`), the name of its schemas. */
function entitySchemaName(name: string): string {
  return (
    name
      .split(/[^a-zA-Z0-9]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("") || name
  );
}

type Json = Record<string, unknown>;

/** A field that may be empty: the table answers null for it, and takes null to clear it. */
function nullable(schema: Json): Json {
  return { ...schema, type: [schema.type, "null"], ...(Array.isArray(schema.enum) ? { enum: [...(schema.enum as unknown[]), null] } : {}) };
}

/**
 * Story 15.11: a refusal or failure, as an app's routes answer it: `error` is a code with a message, or only a text (the
 * workspace guard's refusals and a 500). Written out in each operation, not as a component: an app's add-entity refuses
 * a schema name that openapi.json already has.
 */
export function errorAnswer(): Json {
  const coded = { type: "object", properties: { code: { type: "string" }, message: { type: "string" } }, required: ["code", "message"] };
  const schema = { type: "object", properties: { error: { oneOf: [coded, { type: "string" }] } }, required: ["error"] };
  return { description: "Refused or failed", content: { "application/json": { schema } } };
}

/** The workspace header of a guarded route. Not required: an API key has its own workspace (a session must send it). */
export function workspaceHeaderParameter(): Json {
  const description = "The workspace of the call. A session must send it; an API key has its own workspace and can leave it out";
  return { name: "X-Workspace-Id", in: "header", required: false, schema: { type: "string" }, description };
}

/** The OpenAPI component schemas and path items of one entity's CRUD routes. */
export function entityOpenApi(
  entity: Pick<Entity, "name" | "fields">,
  context: EntityApiContext,
): { schemas: Record<string, Json>; paths: Record<string, Json> } {
  const pascalName = entitySchemaName(entity.name);
  const fieldProps: Record<string, Json> = {};
  const requiredInputFields: string[] = [];
  for (const field of entity.fields) {
    fieldProps[field.name] = field.required ? entityFieldJsonSchema(field) : nullable(entityFieldJsonSchema(field));
    if (field.required) requiredInputFields.push(field.name);
  }
  const written = { type: "string", description: "UTC, as SQLite writes it: YYYY-MM-DD HH:MM:SS" };
  const full: Json = {
    type: "object",
    properties: {
      id: { type: "string" },
      ...fieldProps,
      created_at: written,
      updated_at: written,
    },
    required: ["id", ...Object.keys(fieldProps), "created_at", "updated_at"],
  };
  const create: Json = { type: "object", properties: { ...fieldProps }, ...(requiredInputFields.length > 0 ? { required: requiredInputFields } : {}) };
  const update: Json = { type: "object", properties: { ...fieldProps } };
  const schemas: Record<string, Json> = { [pascalName]: full, [`${pascalName}Create`]: create, [`${pascalName}Update`]: update };
  if (entity.name !== pascalName) Object.assign(schemas, { [entity.name]: full, [`${entity.name}Create`]: create, [`${entity.name}Update`]: update });

  const security: Array<Record<string, string[]>> = context.workspaceHeader
    ? [
        { BearerAuth: [], WorkspaceHeader: [] },
        { SessionCookie: [], WorkspaceHeader: [] },
      ]
    : [{ BearerAuth: [] }, { SessionCookie: [] }];
  const header = context.workspaceHeader ? [workspaceHeaderParameter()] : [];
  const brick = context.brick ? { "x-px-brick": context.brick } : {};
  const op = (verb: string, summary: string): Json => ({
    operationId: `${verb}_${entity.name}`,
    summary,
    tags: [context.tag, entity.name],
    ...brick,
    security,
  });
  const json = (schema: Json) => ({ "application/json": { schema } });
  const refTo = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const ref = (name: string) => json(refTo(name));
  const item = json({ type: "object", properties: { item: refTo(pascalName) }, required: ["item"] });
  const refused = { default: errorAnswer() };
  const notFound = { "404": { ...errorAnswer(), description: "Record not found" }, ...refused };
  const itemParameters = [...header, { name: "id", in: "path", required: true, schema: { type: "string" }, description: `${entity.name} record ID` }];

  const paths: Record<string, Json> = {
    [`${context.mountAt}/${entity.name}`]: {
      ...brick,
      get: {
        ...op("list", `List ${entity.name}`),
        parameters: [
          ...header,
          ...ENTITY_LIST_QUERY.map((q) => ({ name: q.name, in: "query", required: false, schema: q.schema, description: q.description })),
        ],
        responses: {
          "200": {
            description: `List of ${entity.name}`,
            content: json({
              type: "object",
              properties: {
                items: { type: "array", items: refTo(pascalName) },
                total: { type: "integer", description: "How many records the workspace has" },
                limit: { type: "integer" },
                offset: { type: "integer" },
              },
              required: ["items", "total", "limit", "offset"],
            }),
          },
          ...refused,
        },
      },
      post: {
        ...op("create", `Create ${entity.name}`),
        ...(header.length > 0 ? { parameters: header } : {}),
        requestBody: { required: true, content: ref(`${pascalName}Create`) },
        responses: { "201": { description: `Created ${entity.name}`, content: item }, ...refused },
      },
    },
    [`${context.mountAt}/${entity.name}/{id}`]: {
      ...brick,
      get: {
        ...op("get", `Get ${entity.name} by ID`),
        parameters: itemParameters,
        responses: { "200": { description: `${entity.name} record`, content: item }, ...notFound },
      },
      patch: {
        ...op("update", `Update ${entity.name}`),
        parameters: itemParameters,
        requestBody: { required: true, content: ref(`${pascalName}Update`) },
        responses: { "200": { description: `Updated ${entity.name}`, content: item }, ...notFound },
      },
      delete: {
        ...op("delete", `Delete ${entity.name}`),
        parameters: itemParameters,
        responses: {
          "200": { description: `Deleted ${entity.name}`, content: json({ type: "object", properties: { deleted: { const: true } }, required: ["deleted"] }) },
          ...notFound,
        },
      },
    },
  };
  return { schemas, paths };
}

/** An entity table's row in src/privacy.generated.ts: workspace data, erased with its workspace, exported. */
export function entityPrivacyTable(entity: Pick<Entity, "name">): { table: string; subject: "workspace"; erase: "delete"; export: true } {
  return { table: tableName(entity), subject: "workspace", erase: "delete", export: true };
}
