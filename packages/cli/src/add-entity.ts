// Adds a table to the app: `npm run add-entity <name> [field:type ...]` (story 4.18). One command does what adding a
// table by hand takes:
//   - src/entities.json gains the table's declaration (the app derives its routes, guards and MCP tools from it at start);
//   - migrations/<next number>_entity__<name>.sql creates the table;
//   - src/index.ts's MIGRATIONS lists that migration with its sha256, so the readiness check (GET /readyz) waits for it;
//   - openapi.json describes its routes and schemas;
//   - client/api.types.ts, the types of the app's API client, is written again from it (when the app has client/);
//   - src/privacy.generated.ts exports and erases its rows with their workspace.
// Every check runs before anything is written: a name that is taken (by a table of the app or by a brick's routes), a
// name or field that is not allowed, or a file that is not as generated changes nothing and exits 1.
//
// A field is `<name>:<type>`, with `!` at the end when it is required, and for some types an argument after a second
// colon: `title:text!`, `body:longtext`, `count:number`, `done:boolean`, `due:date`, `status:enum:open,closed`,
// `customer_id:relation:customers`, `price:money:INR,USD`; `text` and `longtext` take an optional maximum length
// (`title:text:200`). With no field, the table gets one required `title:text`.
//
// The rules are the SDK's (parseEntities, entityDdl, entityOpenApi, entityPrivacyTable), the same the app was assembled
// with. Run it again for another table; to change a table that exists, write a migration of your own.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { entityDdl, entityOpenApi, entityPrivacyTable, parseEntities } from "@tangebricks/sdk";
import type { EntityApiContext } from "@tangebricks/sdk";
import { API_TYPES, TYPES_START, apiTypes } from "./api-client.ts";

/** What eject knows and the app does not: the route names a table may not take, and where the entity routes are. */
export interface AddEntityConfig {
  reserved: readonly string[];
  api: EntityApiContext;
}

type AddEntityPlan = { ok: true; entity: string; files: Record<string, string> } | { ok: false; errors: string[] };

const ENTITIES = "src/entities.json";
const ENTRY = "src/index.ts";
const OPENAPI = "openapi.json";
const PRIVACY = "src/privacy.generated.ts";
const MIGRATIONS_DIR = "migrations";
const MIGRATIONS_LIST = /(const MIGRATIONS: ReadonlyArray<\{ name: string; sha256: string \}> = )(\[[\s\S]*?\]);/;
const PRIVACY_LIST = /(const PRIVACY_TABLES: Array<[^\n]*> = )(\[[\s\S]*?\]);\n/;
const ARGUMENT_TYPES: Record<string, { key: string; list?: boolean; number?: boolean; needed: boolean }> = {
  text: { key: "maxLength", number: true, needed: false },
  longtext: { key: "maxLength", number: true, needed: false },
  enum: { key: "values", list: true, needed: true },
  relation: { key: "relation", needed: true },
  money: { key: "currencies", list: true, needed: true },
};
const PLAIN_TYPES = new Set(["number", "boolean", "date"]);
const DEFAULT_FIELD = "title:text!";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/** A migration's name without its leading counter, as the readiness check compares them (story 4.31 shares it). */
export const migrationKey = (name: string) => name.replace(/^\d+_/, "");

/** The counter after the highest one among the migration file names (1 when there is none). */
export const nextMigrationCounter = (files: readonly string[]) => files.reduce((max, f) => Math.max(max, Number(/^(\d+)_/.exec(f)?.[1] ?? 0)), 0) + 1;

/** A migration file name: the counter in four digits, then the key. */
export const migrationFileName = (counter: number, key: string) => `${String(counter).padStart(4, "0")}_${key}`;

/** The MIGRATIONS list of src/index.ts as generated; undefined when it has none or (an error pushed) it does not parse. */
export function registeredMigrations(entryText: string, errors: string[]): Array<{ name: string; sha256: string }> | undefined {
  const list = MIGRATIONS_LIST.exec(entryText);
  return list ? (parseJson(`${ENTRY}'s MIGRATIONS`, list[2], errors) as Array<{ name: string; sha256: string }> | undefined) : undefined;
}

/** Whether a file has Windows line ends throughout, which what is written into it then gets too. */
export const windowsLines = (text: string) => text.includes("\r\n") && !/(?:^|[^\r])\n/.test(text);

/** Story 4.31: src/index.ts with `added` appended to its MIGRATIONS list, each with the sha256 of its SQL. */
export function withMigrations(
  entryText: string,
  registered: ReadonlyArray<{ name: string; sha256: string }>,
  added: ReadonlyArray<{ name: string; sql: string }>,
): string {
  const list = [...registered, ...added.map((m) => ({ name: m.name, sha256: sha256(m.sql) }))];
  const text = JSON.stringify(list, null, 2);
  return entryText.replace(MIGRATIONS_LIST, (_, head: string) => `${head}${windowsLines(entryText) ? text.replaceAll("\n", "\r\n") : text};`);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  return value;
}

/** One field declaration from `<name>:<type>[:<argument>][!]`, or the problem with it. */
export function parseFieldSpec(spec: string): { field: Record<string, unknown> } | { error: string } {
  const required = spec.endsWith("!");
  const parts = (required ? spec.slice(0, -1) : spec).split(":");
  const [name, type, argument, ...rest] = parts;
  const types = [...PLAIN_TYPES, ...Object.keys(ARGUMENT_TYPES)].sort().join(", ");
  if (!name || !type || rest.length > 0) return { error: `field "${spec}": write it as <name>:<type>, for example title:text! (types: ${types})` };
  const field: Record<string, unknown> = { name, type, required };
  if (PLAIN_TYPES.has(type)) {
    if (argument !== undefined) return { error: `field "${spec}": type ${type} takes no argument` };
    return { field };
  }
  const takes = ARGUMENT_TYPES[type];
  if (!takes) return { error: `field "${spec}": unknown type "${type}" (types: ${types})` };
  if (argument === undefined || argument === "") {
    if (takes.needed)
      return {
        error: `field "${spec}": type ${type} needs its ${takes.key} after a colon, for example ${name}:${type}:${type === "relation" ? "customers" : type === "money" ? "INR" : "open,closed"}`,
      };
    return { field };
  }
  if (takes.number) {
    if (!/^\d+$/.test(argument)) return { error: `field "${spec}": the maximum length of a ${type} field is a whole number` };
    field[takes.key] = Number(argument);
  } else field[takes.key] = takes.list ? argument.split(",") : argument;
  return { field };
}

function readText(folder: string, path: string, errors: string[]): string | undefined {
  const at = join(folder, path);
  if (!existsSync(at)) {
    errors.push(`${path} is missing: run this in the app's folder (the one with package.json)`);
    return undefined;
  }
  return readFileSync(at, "utf8");
}

function parseJson(path: string, text: string | undefined, errors: string[]): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    errors.push(`${path} is not valid JSON (${(error as Error).message})`);
    return undefined;
  }
}

/**
 * Every file the command writes, as it will write it, or every reason it will not. Reads the folder and writes nothing.
 */
function planAddEntity(folder: string, args: readonly string[], config: AddEntityConfig): AddEntityPlan {
  const [name, ...specs] = args;
  if (!name || name.startsWith("-"))
    return { ok: false, errors: ["usage: npm run add-entity <name> [field:type ...]   (for example: npm run add-entity notes title:text! done:boolean)"] };
  const errors: string[] = [];
  const fields: Array<Record<string, unknown>> = [];
  for (const spec of specs.length > 0 ? specs : [DEFAULT_FIELD]) {
    const parsed = parseFieldSpec(spec);
    if ("error" in parsed) errors.push(parsed.error);
    else fields.push(parsed.field);
  }

  const entitiesText = readText(folder, ENTITIES, errors);
  const entryText = readText(folder, ENTRY, errors);
  const openapiText = readText(folder, OPENAPI, errors);
  const privacyText = existsSync(join(folder, PRIVACY)) ? readFileSync(join(folder, PRIVACY), "utf8") : undefined;
  const declared = parseJson(ENTITIES, entitiesText, errors);
  const openapi = parseJson(OPENAPI, openapiText, errors) as
    { paths?: Record<string, unknown>; components?: Record<string, Record<string, unknown>> } | undefined;
  if (declared !== undefined && !Array.isArray(declared)) errors.push(`${ENTITIES} is not a list of tables`);
  if (errors.length > 0) return { ok: false, errors };
  const existing = declared as Array<{ name?: unknown }>;

  // Taken already: by a table of the app (a second run, or a name in use), or by a file a table of this name left.
  const taken: string[] = [];
  if (existing.some((e) => e.name === name)) taken.push(ENTITIES);
  const migrationFiles = existsSync(join(folder, MIGRATIONS_DIR)) ? readdirSync(join(folder, MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")) : [];
  const migrationName = `entity__${name}.sql`;
  if (migrationFiles.some((f) => migrationKey(f) === migrationName)) taken.push(`${MIGRATIONS_DIR}/`);
  if (taken.length > 0) return { ok: false, errors: [`entity "${name}" already exists (${taken.join(", ")}); nothing was changed`] };

  // The SDK's rules, on the whole set: name, fields, relations, the route names bricks use.
  const raw = { name, workspaceScoped: true, fields };
  const parsed = parseEntities([...existing, raw], new Set(config.reserved));
  if (!parsed.ok) return { ok: false, errors: parsed.errors.map((e) => e.replace(new RegExp(`^entities\\.${existing.length}[.:] ?`), `table ${name}: `)) };
  const entity = parsed.entities.find((e) => e.name === name)!;

  // The migration, next after the last one, and its entry in MIGRATIONS with the sha256 the readiness check compares.
  const fileName = migrationFileName(nextMigrationCounter(migrationFiles), migrationName);
  const ddl = entityDdl(entity);
  const registered = registeredMigrations(entryText!, errors);
  if (!MIGRATIONS_LIST.test(entryText!))
    errors.push(`${ENTRY} has no MIGRATIONS list as the app was generated with; add the table by hand (docs/add-a-table.md)`);
  else if (registered?.some((m) => migrationKey(m.name) === migrationName)) errors.push(`${ENTRY}'s MIGRATIONS already lists a migration ${migrationName}`);

  // The API description: the same paths and schemas the assembler writes for a declared table.
  const api = entityOpenApi(entity, config.api);
  const paths = { ...openapi?.paths };
  const schemas = { ...openapi?.components?.schemas };
  for (const path of Object.keys(api.paths)) if (path in paths) errors.push(`${OPENAPI} already describes ${path}`);
  for (const schema of Object.keys(api.schemas)) if (schema in schemas) errors.push(`${OPENAPI} already has a schema ${schema}`);
  // An operationId a brick's route already uses (`api_keys` would make list_api_keys twice), as the assembler refuses.
  const operationIds = new Set(
    Object.values(paths).flatMap((item) => Object.values((item ?? {}) as Record<string, { operationId?: unknown }>).map((op) => op?.operationId)),
  );
  for (const item of Object.values(api.paths))
    for (const op of Object.values(item as Record<string, { operationId?: unknown }>))
      if (typeof op?.operationId === "string" && operationIds.has(op.operationId))
        errors.push(`${OPENAPI}: operationId "${op.operationId}" is already used by another route; pick another table name`);

  // The privacy rules (only in an app with workspace data to export and erase): the table goes first, as the newest.
  const row = entityPrivacyTable(entity);
  const privacy = privacyText === undefined ? undefined : PRIVACY_LIST.exec(privacyText);
  const rules = privacy ? (parseJson(`${PRIVACY}'s PRIVACY_TABLES`, privacy[2], errors) as Array<{ table: string }> | undefined) : undefined;
  if (privacyText !== undefined && !privacy)
    errors.push(`${PRIVACY} has no PRIVACY_TABLES list as the app was generated with; add the table by hand (docs/add-a-table.md)`);
  else if (rules?.some((r) => r.table === row.table)) errors.push(`${PRIVACY} already lists ${row.table}`);
  if (errors.length > 0) return { ok: false, errors };

  const files: Record<string, string> = {
    [`${MIGRATIONS_DIR}/${fileName}`]: ddl,
    [ENTRY]: withMigrations(entryText!, registered!, [{ name: fileName, sql: ddl }]),
    [ENTITIES]: json([...existing, entity]),
  };
  const securitySchemes: Record<string, unknown> = { ...openapi?.components?.securitySchemes };
  if (config.api.workspaceHeader && !securitySchemes.WorkspaceHeader)
    securitySchemes.WorkspaceHeader = { type: "apiKey", in: "header", name: "X-Workspace-Id", description: "Active workspace identifier header" };
  files[OPENAPI] = json(
    sortKeys({
      ...openapi,
      paths: { ...paths, ...api.paths },
      components: {
        ...openapi?.components,
        schemas: { ...schemas, ...api.schemas },
        ...(Object.keys(securitySchemes).length > 0 ? { securitySchemes } : {}),
      },
    }),
  );
  if (existsSync(join(folder, API_TYPES)) && readFileSync(join(folder, API_TYPES), "utf8").startsWith(TYPES_START))
    files[API_TYPES] = apiTypes(JSON.parse(files[OPENAPI]));
  if (privacy && rules) files[PRIVACY] = privacyText!.replace(PRIVACY_LIST, (_, head: string) => `${head}${JSON.stringify([row, ...rules], null, 2)};\n`);
  return { ok: true, entity: name, files };
}

/** The command: plans, then writes every file or none. Returns the exit code. */
export function main(argv: readonly string[], config: AddEntityConfig, folder = process.cwd(), log: (line: string) => void = (l) => console.log(l)): number {
  const plan = planAddEntity(folder, argv, config);
  if (!plan.ok) {
    for (const error of plan.errors) log(`add-entity: ${error}`);
    return 1;
  }
  mkdirSync(join(folder, MIGRATIONS_DIR), { recursive: true });
  for (const [path, text] of Object.entries(plan.files)) writeFileSync(join(folder, path), text);
  log(`add-entity: added table ${plan.entity}:\n  ${Object.keys(plan.files).join("\n  ")}`);
  log(
    "Next: apply the new migration. In an app made by npm create, `npm run dev` applies it locally and `npm run deploy` to your " +
      "Cloudflare database; otherwise run `npx wrangler d1 migrations apply <binding> --local` (and `--remote`).",
  );
  return 0;
}
