// Story 15.11: an app's openapi.json, brought up to date in place. An upgrade takes the operations a brick's new release
// changes, and `tangebricks client` describes the app's own tables as the current SDK does. What the user wrote stays.
import { entityOpenApi, parseEntities } from "@tangebricks/sdk";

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
/** What a route takes. Its texts and answers are left out: an older release worded them in another way. */
const takes = (operation: unknown) => {
  const { summary: _summary, description: _description, responses: _responses, ...rest } = operation as Json;
  return rest;
};
const written = (doc: Doc, before: string) => {
  const text = `${JSON.stringify(sorted(doc), null, 2)}\n`;
  return before.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
};

/**
 * The app's document with what changed between the app assembled with the old releases and with the new ones. An
 * operation the user changed is kept and named in `kept`.
 */
export function mergeOpenApi(ours: string, before: string, after: string): { text: string; kept: string[] } {
  const [doc, was, will] = [parse(ours), parse(before), parse(after)];
  const paths: Paths = { ...doc.paths };
  const kept: string[] = [];
  let changed = false;
  for (const path of new Set([...Object.keys(was.paths ?? {}), ...Object.keys(will.paths ?? {})])) {
    for (const method of METHODS) {
      const [a, b, o] = [was.paths?.[path]?.[method], will.paths?.[path]?.[method], paths[path]?.[method]];
      if (same(a, b) || same(o, b)) continue;
      // Gone from the app's document already: the user took it out.
      if (o === undefined && a !== undefined) continue;
      if (o !== undefined && (a === undefined || !same(takes(o), takes(a)))) {
        kept.push(`${method.toUpperCase()} ${path}`);
        continue;
      }
      const item: Json = { ...will.paths?.[path], ...paths[path], [method]: b };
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

/** The app's document with its own tables described anew: a table whose list route it has, under the same path and guard. */
export function describeTables(ours: string, entities: unknown): string {
  const parsed = parseEntities(entities);
  if (!parsed.ok) return ours;
  const doc = parse(ours);
  const paths: Paths = { ...doc.paths };
  const schemas: Json = { ...doc.components?.schemas };
  for (const entity of parsed.entities) {
    const found = Object.entries(paths).find(
      ([path, item]) => path.endsWith(`/${entity.name}`) && (item.get as Json | undefined)?.operationId === `list_${entity.name}`,
    );
    if (!found) continue;
    const [path, item] = found;
    const get = item.get as { tags?: string[]; security?: Json[] };
    const brick = item["x-px-brick"];
    const api = entityOpenApi(entity, {
      mountAt: path.slice(0, -entity.name.length - 1),
      ...(typeof brick === "string" ? { brick } : {}),
      tag: get.tags?.[0] ?? "entities",
      workspaceHeader: (get.security ?? []).some((one) => "WorkspaceHeader" in one),
    });
    for (const [at, described] of Object.entries(api.paths)) if (paths[at]) paths[at] = { ...paths[at], ...described };
    Object.assign(schemas, api.schemas);
  }
  const next: Doc = { ...doc, paths, components: { ...doc.components, schemas } };
  return same(next, doc) ? ours : written(next, ours);
}
