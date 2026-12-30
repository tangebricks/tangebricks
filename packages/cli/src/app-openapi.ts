// Story 15.11: an app's openapi.json, brought up to date in place. An upgrade takes the operations a brick's new release
// changes, and `tangebricks client` describes the app's own tables as the current SDK does. What the user wrote stays.
import { entityFieldJsonSchema, entityOpenApi, parseEntities } from "@tangebricks/sdk";
import type { Entity, EntityApiContext } from "@tangebricks/sdk";

type Json = Record<string, unknown>;
type Paths = Record<string, Json>;
interface Doc extends Json {
  paths?: Paths;
  components?: { schemas?: Json; securitySchemes?: Json } & Json;
}

const METHODS = ["get", "post", "put", "patch", "delete"];
const parse = (text: string): Doc => JSON.parse(text) as Doc;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, entry]) => [name, sorted(entry)]),
  );
}
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `ours` with what changed from `was` to `will`: a value the user changed, added or took out stays as it is. `depth` says
 * how many levels of keys are compared one by one (1: an operation's parameters, body and answers, each as a whole, so
 * that no answer is half the user's). `clash` is called when the user and the release changed the same value.
 */
function merged(ours: unknown, was: unknown, will: unknown, depth: number, clash: () => void = () => {}): unknown {
  if (same(ours, was)) return will;
  if (same(was, will) || same(ours, will)) return ours;
  if (depth === 0 || !isObject(ours) || !isObject(was) || !isObject(will)) {
    clash();
    return ours;
  }
  const out: Json = {};
  for (const name of new Set([...Object.keys(ours), ...Object.keys(will)])) {
    const value = merged(ours[name], was[name], will[name], depth - 1, clash);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** The workspace header as releases before 15.11 described it. */
const olderHeader = (parameters: unknown): unknown =>
  Array.isArray(parameters)
    ? parameters.map((one: Json) => (one.name === "X-Workspace-Id" ? { ...one, required: true, description: "Workspace context identifier" } : one))
    : parameters;

/** A brick's operation as those releases described it: one answer, `default`, and no word that a placeholder is one. */
function olderOperation(operation: unknown): unknown {
  if (!isObject(operation)) return operation;
  const { description: _placeholder, ...rest } = operation;
  const out: Json = { ...rest, ...(rest.parameters === undefined ? {} : { parameters: olderHeader(rest.parameters) }) };
  if (isObject(rest.responses) && "2XX" in rest.responses)
    out.responses = {
      default: {
        description: "The route's JSON answer: its own status, and `{ error: { code, message } }` on a refusal",
        content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
      },
    };
  return out;
}

/** A table as those releases described it: the bare record as the answer, with its workspace_id, and no paging. */
function olderTable(entity: Entity, context: EntityApiContext, now: ReturnType<typeof entityOpenApi>): ReturnType<typeof entityOpenApi> {
  const fields = Object.fromEntries(entity.fields.map((field) => [field.name, entityFieldJsonSchema(field)]));
  const required = entity.fields.filter((field) => field.required).map((field) => field.name);
  const time = { type: "string", format: "date-time" };
  const schemas = Object.fromEntries(
    // The record, what creates it and what updates it, under each of the table's schema names.
    Object.keys(now.schemas).map((name, i): [string, Json] => {
      if (i % 3 === 1) return [name, { type: "object", properties: fields, ...(required.length > 0 ? { required } : {}) }];
      if (i % 3 === 2) return [name, { type: "object", properties: fields }];
      const properties = { id: { type: "string" }, workspace_id: { type: "string" }, ...fields, created_at: time, updated_at: time };
      return [name, { type: "object", properties, required: ["id", "workspace_id", ...required, "created_at", "updated_at"] }];
    }),
  );
  const collection = `${context.mountAt}/${entity.name}`;
  const record = Object.keys(now.schemas)[0]!;
  const ref = { "application/json": { schema: { $ref: `#/components/schemas/${record}` } } };
  const items = { type: "object", properties: { items: { type: "array", items: { $ref: `#/components/schemas/${record}` } } }, required: ["items"] };
  const missing = { "404": { description: "Record not found" } };
  const answers: Record<string, Json> = {
    [`get ${collection}`]: { "200": { description: `List of ${entity.name}`, content: { "application/json": { schema: items } } } },
    [`post ${collection}`]: { "201": { description: `Created ${entity.name}`, content: ref } },
    [`get ${collection}/{id}`]: { "200": { description: `${entity.name} record`, content: ref }, ...missing },
    [`patch ${collection}/{id}`]: { "200": { description: `Updated ${entity.name}`, content: ref }, ...missing },
    [`delete ${collection}/{id}`]: { "200": { description: `Deleted ${entity.name}` }, ...missing },
  };
  const paths = structuredClone(now.paths) as Paths;
  for (const [path, item] of Object.entries(paths))
    for (const method of METHODS) {
      const operation = item[method] as Json | undefined;
      if (!operation) continue;
      const parameters = olderHeader((operation.parameters as Json[] | undefined)?.filter((one) => one.in !== "query")) as Json[] | undefined;
      operation.responses = answers[`${method} ${path}`];
      delete operation.parameters;
      if (parameters && parameters.length > 0) operation.parameters = parameters;
    }
  return { schemas, paths };
}

const written = (doc: Doc, before: string) => {
  const text = `${JSON.stringify(sorted(doc), null, 2)}\n`;
  return before.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
};

/**
 * The app's document with what changed between the app assembled with the old releases and with the new ones. What
 * the user changed in an operation stays (their answer of a route, say). When the release changed the same part, the whole
 * operation is kept and named in `kept`. Undefined when the app's document is not JSON.
 */
export function mergeOpenApi(ours: string, before: string, after: string): { text: string; kept: string[] } | undefined {
  let doc: Doc;
  try {
    doc = parse(ours);
  } catch {
    return undefined;
  }
  const [was, will] = [parse(before), parse(after)];
  const paths: Paths = { ...doc.paths };
  const kept: string[] = [];
  let changed = false;
  for (const path of new Set([...Object.keys(was.paths ?? {}), ...Object.keys(will.paths ?? {})])) {
    for (const method of METHODS) {
      const [a, b, o] = [was.paths?.[path]?.[method], will.paths?.[path]?.[method], paths[path]?.[method]];
      if (same(a, b) || same(o, b)) continue;
      // Gone from the app's document already: the user took it out.
      if (o === undefined && a !== undefined) continue;
      // The app's document can still be worded as an older release did.
      let clashed = false;
      const next = merged(merged(o, olderOperation(a), a, 1), a, b, 1, () => (clashed = true));
      if (clashed) {
        kept.push(`${method.toUpperCase()} ${path}`);
        continue;
      }
      const item: Json = { ...will.paths?.[path], ...paths[path], [method]: next };
      for (const other of METHODS) if (other !== method && paths[path]?.[other] === undefined) delete item[other];
      if (b === undefined) delete item[method];
      if (METHODS.some((m) => item[m] !== undefined)) paths[path] = item;
      else delete paths[path];
      changed = true;
    }
  }
  if (!changed) return { text: ours, kept };
  const securitySchemes = { ...will.components?.securitySchemes, ...doc.components?.securitySchemes };
  return { text: written({ ...doc, paths, components: { ...doc.components, securitySchemes } }, ours), kept };
}

/**
 * The app's document with its own tables described anew: a table whose list route it has, under the same path and guard.
 * Only what an older release wrote is replaced, so the user's own texts, fields and answers stay. `kept` names what the
 * user changed where this release describes it in another way, and the tables that were not found.
 */
export function describeTables(ours: string, entities: unknown): { text: string; kept: string[] } {
  const parsed = parseEntities(entities);
  if (!parsed.ok) return { text: ours, kept: [] };
  const doc = parse(ours);
  const kept: string[] = [];
  const paths: Paths = { ...doc.paths };
  const schemas: Json = { ...doc.components?.schemas };
  for (const entity of parsed.entities) {
    const found = Object.entries(paths).find(
      ([path, item]) => path.endsWith(`/${entity.name}`) && (item.get as Json | undefined)?.operationId === `list_${entity.name}`,
    );
    if (!found) {
      kept.push(`the table ${entity.name} (no list route with the operationId list_${entity.name})`);
      continue;
    }
    const [path, item] = found;
    const get = item.get as { tags?: string[]; security?: Json[] };
    const brick = item["x-px-brick"];
    const context: EntityApiContext = {
      mountAt: path.slice(0, -entity.name.length - 1),
      ...(typeof brick === "string" ? { brick } : {}),
      tag: get.tags?.[0] ?? "entities",
      workspaceHeader: (get.security ?? []).some((one) => "WorkspaceHeader" in one),
    };
    const now = entityOpenApi(entity, context);
    const older = olderTable(entity, context, now);
    for (const [at, described] of Object.entries(now.paths as Paths)) {
      if (!paths[at]) continue;
      const next: Json = { ...paths[at] };
      for (const method of METHODS)
        if (next[method] !== undefined)
          next[method] = merged(next[method], (older.paths as Paths)[at]?.[method], described[method], 1, () => kept.push(`${method.toUpperCase()} ${at}`));
      paths[at] = next;
    }
    // Three levels: the schema's own keys, its fields, and each field's keys (so a description of the user's stays).
    for (const [name, schema] of Object.entries(now.schemas))
      if (schemas[name]) schemas[name] = merged(schemas[name], older.schemas[name], schema, 3, () => kept.push(`the schema ${name}`));
  }
  const next: Doc = { ...doc, paths, components: { ...doc.components, schemas } };
  return { text: same(next, doc) ? ours : written(next, ours), kept: [...new Set(kept)] };
}
