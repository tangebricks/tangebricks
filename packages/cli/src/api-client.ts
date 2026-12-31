// Story 15.11: the types of an app's API, written from its openapi.json into client/api.types.ts: `npm run client`.
// `npm run client -- --check` (part of `npm run typecheck`) writes nothing and fails when they are out of date.
//
// One interface per schema a route uses, and ApiRoutes: for each path and method what it takes (path, query, headers,
// body) and what it answers. client/api.ts calls the routes with them. Only `node:` modules are imported, so an app runs
// this without installing anything. An app without client/ is left alone: the client can be deleted.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Where the client is in an app. */
export const API_TYPES = "client/api.types.ts";
/** How the generated file starts, whichever release wrote it. */
const TYPES_START = "// The types of the app's API, written from openapi.json";
const OPENAPI = "openapi.json";
const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const COMPONENT = "#/components/schemas/";
const WORKSPACE_HEADER = "x-workspace-id";

type Json = Record<string, unknown>;
const record = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const key = (name: string) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
const unique = (types: string[]) => [...new Set(types)];
const indent = (text: string) => text.replaceAll("\n", "\n  ");

/** A comment line, or nothing. The text comes from the document, so it can never end the comment. */
function comment(...parts: unknown[]): string {
  const text = parts
    .filter((part) => typeof part === "string" && part.trim() !== "")
    .join(". ")
    .replace(/\s+/g, " ")
    .replaceAll("*/", "*\\/");
  return text === "" ? "" : `/** ${text} */\n`;
}

/** The text of client/api.types.ts for an OpenAPI 3 document. The same document gives the same text. */
export function apiTypes(document: unknown): string {
  const doc = record(document);
  const components = record(doc.components);
  const schemas = record(components.schemas);
  /** Schema name in the document -> its name here, in the order the routes use them. */
  const names = new Map<string, string>();
  const taken = new Set(["ApiRoutes", "Record"]);
  const nameOf = (schema: string): string => {
    const known = names.get(schema);
    if (known) return known;
    const words = schema.split(/[^A-Za-z0-9]+/).filter(Boolean);
    const pascal = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
    const first = /^[A-Za-z]/.test(pascal) ? pascal : `Schema${pascal}`;
    let name = first;
    for (let n = 2; taken.has(name); n += 1) name = `${first}${n}`;
    taken.add(name);
    names.set(schema, name);
    return name;
  };

  const objectType = (schema: Json): string => {
    const required = new Set(list(schema.required));
    const properties = Object.entries(record(schema.properties));
    const rest = schema.additionalProperties;
    const open = rest === true || Object.keys(record(rest)).length > 0;
    if (properties.length === 0) return rest === false ? "Record<string, never>" : `Record<string, ${open && rest !== true ? typeOf(rest) : "unknown"}>`;
    const lines = properties.map(([name, value]) => {
      const { description, format } = record(value);
      const note = comment(description, description === undefined && typeof format === "string" ? `Format: ${format}` : undefined);
      return `${note}${key(name)}${required.has(name) ? "" : "?"}: ${typeOf(value)};`;
    });
    if (open) lines.push("[name: string]: unknown;");
    return `{\n  ${lines.map(indent).join("\n  ")}\n}`;
  };

  function typeOf(value: unknown): string {
    if (value === false) return "never";
    const schema = record(value);
    if (typeof schema.$ref === "string") {
      const name = schema.$ref.startsWith(COMPONENT) ? schema.$ref.slice(COMPONENT.length) : undefined;
      return name !== undefined && Object.hasOwn(schemas, name) ? nameOf(name) : "unknown";
    }
    const orNull = (type: string) => (schema.nullable === true && type !== "unknown" ? unique([type, "null"]).join(" | ") : type);
    if ("const" in schema) return orNull(JSON.stringify(schema.const));
    if (Array.isArray(schema.enum)) return orNull(unique(schema.enum.map((one) => JSON.stringify(one))).join(" | ") || "never");
    const parts: string[] = [];
    for (const choice of [schema.oneOf, schema.anyOf])
      if (Array.isArray(choice)) {
        const types = unique(choice.map(typeOf));
        parts.push(types.includes("unknown") ? "unknown" : types.join(" | "));
      }
    for (const part of list(schema.allOf)) parts.push(typeOf(part));
    const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
    if (types.length === 0 && (schema.properties !== undefined || schema.additionalProperties !== undefined)) types.push("object");
    if (types.length === 0 && schema.items !== undefined) types.push("array");
    const plain = unique(
      types.map((type) => {
        if (type === "object") return objectType(schema);
        if (type === "array") {
          const item = typeOf(schema.items);
          return item.includes(" | ") || item.includes(" & ") ? `(${item})[]` : `${item}[]`;
        }
        if (type === "integer" || type === "number") return "number";
        return type === "string" || type === "boolean" || type === "null" ? type : "unknown";
      }),
    );
    if (plain.length > 0) parts.push(plain.join(" | "));
    const known = unique(parts.filter((part) => part !== "unknown"));
    if (known.length === 0) return "unknown";
    return orNull(known.length === 1 ? known[0]! : known.map((part) => (part.includes(" | ") ? `(${part})` : part)).join(" & "));
  }

  /** The JSON schema of a body or an answer; undefined when it has no JSON. */
  const jsonOf = (holder: unknown): unknown => {
    const found = Object.entries(record(record(holder).content)).find(([type]) => /^application\/(?:[\w.-]+\+)?json\b/i.test(type));
    return found && (record(found[1]).schema ?? {});
  };
  const component = (value: unknown): Json => {
    const ref = /^#\/components\/(parameters|requestBodies|responses)\/([^/]+)$/.exec(String(record(value).$ref ?? ""));
    return ref ? record(record(components[ref[1]!])[ref[2]!]) : record(value);
  };

  const answerOf = (responses: Json): string => {
    const good = Object.keys(responses).filter((status) => status.startsWith("2"));
    // A document written before 15.11 describes a brick's route by `default` alone.
    const from = good.length > 0 ? good : Object.keys(responses).filter((status) => status === "default");
    const types = unique(
      from.map((status) => {
        const response = component(responses[status]);
        const schema = jsonOf(response);
        return schema !== undefined ? typeOf(schema) : response.content === undefined && status === "204" ? "undefined" : "unknown";
      }),
    );
    return types.length === 0 || types.includes("unknown") ? "unknown" : types.join(" | ");
  };

  const operationType = (method: string, item: Json, operation: Json): string => {
    const parameters = new Map<string, Json>();
    for (const one of [...list(item.parameters), ...list(operation.parameters)].map(component)) parameters.set(`${String(one.in)} ${String(one.name)}`, one);
    const lines: string[] = [];
    for (const [where, as] of [
      ["path", "path"],
      ["query", "query"],
      ["header", "headers"],
    ] as const) {
      const here = [...parameters.values()].filter((p) => p.in === where && String(p.name).toLowerCase() !== WORKSPACE_HEADER);
      if (here.length === 0) continue;
      const needed = (p: Json) => where === "path" || p.required === true;
      const fields = here.map((p) => {
        // A header is sent as text, whatever the schema says.
        const type = where === "header" ? "string" : typeOf(p.schema);
        return `${comment(p.description)}${key(String(p.name))}${needed(p) ? "" : "?"}: ${type};`;
      });
      lines.push(`${as}${here.some(needed) ? "" : "?"}: {\n  ${fields.map(indent).join("\n  ")}\n};`);
    }
    if (operation.requestBody !== undefined) {
      const body = component(operation.requestBody);
      const schema = jsonOf(body);
      lines.push(`body${body.required === true ? "" : "?"}: ${schema === undefined ? "unknown" : typeOf(schema)};`);
    } else if (operation["x-px-body"] !== "none" && operation["x-px-brick"] !== undefined && /^(?:post|put|patch)$/.test(method)) {
      lines.push(`/** ${OPENAPI} does not say what this route takes. */\nbody?: unknown;`);
    }
    lines.push(`answer: ${answerOf(record(operation.responses))};`);
    return `{\n  ${lines.map(indent).join("\n  ")}\n}`;
  };

  /** A brick that does not declare its routes has a placeholder per path prefix, which may not be a route at all. */
  const placeholder = (path: string, method: string, operation: Json): boolean => {
    const brick = operation["x-px-brick"];
    if (typeof brick !== "string" || typeof operation.operationId !== "string") return false;
    const plain = (text: string) => text.replace(/[^A-Za-z0-9_]/g, "_");
    const start = `${method}_${plain(brick)}_`;
    // One that says what it takes or answers was described by hand.
    const open = (holder: unknown) => {
      const { type, additionalProperties: any, ...rest } = record(jsonOf(component(holder)));
      return type === "object" && any === true && Object.keys(rest).length === 0;
    };
    const described =
      (operation.requestBody !== undefined && !open(operation.requestBody)) || list(operation.parameters).some((p) => record(p).in !== "header");
    if (described || !Object.values(record(operation.responses)).every(open)) return false;
    return operation.operationId.startsWith(start) && plain(path).endsWith(`_${operation.operationId.slice(start.length)}`);
  };

  const routes: string[] = [];
  const left: string[] = [];
  const incoming: string[] = [];
  for (const [path, value] of Object.entries(record(doc.paths))) {
    const item = record(value);
    const all = METHODS.filter((method) => item[method] !== undefined).map((method) => ({ method, operation: record(item[method]) }));
    // Another service calls these and signs what it sends, so a client of the app cannot.
    const operations = all.filter(({ operation }) => operation["x-px-exempt"] !== "webhook");
    if (operations.length < all.length) incoming.push(path);
    const described = operations.filter(({ method, operation }) => !placeholder(path, method, operation));
    if (described.length < operations.length) left.push(path);
    if (described.length === 0) continue;
    const lines = described.map(({ method, operation }) => {
      const permission = operation["x-px-permission"];
      return `${comment(operation.summary, typeof permission === "string" ? `Needs the permission ${permission}` : undefined)}${method}: ${operationType(method, item, operation)};`;
    });
    routes.push(`${JSON.stringify(path)}: {\n  ${lines.map(indent).join("\n  ")}\n};`);
  }

  // A schema can name others, so the map grows while it is read.
  const declared: string[] = [];
  for (const [schema, name] of names) {
    const type = typeOf(schemas[schema]);
    const note = comment(record(schemas[schema]).description);
    // Only a type literal can be an interface: a union or an intersection can start with { and end with } too.
    const literal = type.startsWith("{\n") && type.indexOf("\n}") === type.length - 2;
    declared.push(`${note}${literal ? `export interface ${name} ${type}` : `export type ${name} = ${type};`}`);
  }
  return [
    `${TYPES_START} by \`npm run client\`. The next run writes it again, so change openapi.json and not this file.`,
    ...(left.length > 0
      ? [
          `// ${OPENAPI} does not describe the routes under these paths; call them with \`request()\` (client/api.ts):`,
          ...left.map((path) => `//   ${path.replace(/\s+/g, " ")}`),
        ]
      : []),
    ...(incoming.length > 0
      ? ["// Not here, because another service calls them (a payment provider, for example):", ...incoming.map((path) => `//   ${path.replace(/\s+/g, " ")}`)]
      : []),
    "",
    ...declared.flatMap((text) => [text, ""]),
    "/** Every route: what it takes, and what it answers when it succeeds. */",
    `export interface ApiRoutes {${routes.length > 0 ? `\n  ${routes.map(indent).join("\n  ")}\n` : ""}}`,
    "",
  ].join("\n");
}

/** The app has the generated types. A file of that name written by hand is left alone. */
export function generatedTypes(folder: string): boolean {
  const path = join(folder, API_TYPES);
  return existsSync(path) && readFileSync(path, "utf8").startsWith(TYPES_START);
}

/** The command: writes the types, or with `--check` compares them. Returns the exit code. */
export function main(argv: readonly string[], folder = process.cwd(), log: (line: string) => void = (l) => console.log(l)): number {
  const check = argv.length === 1 && argv[0] === "--check";
  if (argv.length > 0 && !check) {
    log("usage: npm run client [-- --check]");
    return 1;
  }
  const target = join(folder, API_TYPES);
  // No client, or types written by hand: there is nothing to compare.
  if (check && !generatedTypes(folder)) return 0;
  if (!existsSync(join(folder, "client"))) {
    log("client: this app has no client/ folder, so there is nothing to write");
    return 1;
  }
  let text: string;
  try {
    text = apiTypes(JSON.parse(readFileSync(join(folder, OPENAPI), "utf8")));
  } catch (error) {
    log(`client: ${OPENAPI} cannot be read: ${(error as Error).message}`);
    return 1;
  }
  const now = existsSync(target) ? readFileSync(target, "utf8") : undefined;
  if (now?.replaceAll("\r\n", "\n") === text) {
    if (!check) log(`client: ${API_TYPES} is up to date`);
    return 0;
  }
  if (check) {
    log(`client: ${API_TYPES} is out of date: ${OPENAPI} changed since it was written. Run \`npm run client\`, then commit both files.`);
    return 1;
  }
  if (now !== undefined && !generatedTypes(folder)) {
    log(`client: ${API_TYPES} is not the generated file, so it is left as it is; rename or delete it, then run this again`);
    return 1;
  }
  writeFileSync(target, text);
  log(`client: wrote ${API_TYPES} from ${OPENAPI}`);
  return 0;
}
