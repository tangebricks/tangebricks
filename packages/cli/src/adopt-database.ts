// The hand-over of a database a Tangebricks deploy migrated. Such a database records each migration it ran in
// `_projectx_migrations` (name and sha256); wrangler's own table (`d1_migrations`, or the table wrangler.jsonc names in
// `migrations_table`) is empty or missing. Run `wrangler d1 migrations apply` on it as it is and wrangler would run every
// migration again. This hands the migrations that already ran over to wrangler's table, so wrangler sees them as applied:
//
//   node scripts/adopt-database.mjs --remote     (the deployed database; --local for the one `wrangler dev` uses)
//   node scripts/adopt-database.mjs --remote --dry-run     prints what it would write, writes nothing
//   node scripts/adopt-database.mjs --remote --check       fails when a hand-over is still due (the deploy workflow runs it
//                                                          before applying migrations); a database no Tangebricks deploy
//                                                          migrated passes
//   node scripts/adopt-database.mjs --remote --database <name or binding>     another database than wrangler.jsonc's first
//
// With --remote it first prints the database's id and checks, with `wrangler d1 list` (a read), that the id in
// wrangler.jsonc is a database of the account under the name wrangler.jsonc gives it; otherwise it refuses
// (--force-database goes ahead anyway). It also refuses when a migration file was renumbered after wrangler recorded it
// under its old name: wrangler compares file names and would run it again.
//
// It reads both tables first and refuses, writing nothing, when an applied migration is not in migrations/ or its sha256
// differs from the file there (the SQL that ran is not the SQL this folder has). Otherwise it writes one row per applied
// migration into wrangler's table, under this folder's file name, and only rows that are not there yet: running it again
// writes nothing. Migrations that never ran stay pending for `wrangler d1 migrations apply`. It never changes or deletes
// anything else, and it never touches the app's own tables.
//
// The tables of src/entities.json are the exception to the sha256 rule. A field change in Studio gives their CREATE TABLE
// another text and runs ALTERs instead, recorded under names of their own (9004_add_column__notes_body.sql) that have no
// file here. Such a table is judged by its columns, as /readyz does: with every column src/entities.json names, and no
// other one that has to be given, its migration counts as run and the ALTERs need no row in wrangler's table.
//
// A table of an entity that src/entities.json no longer has (removed in Studio) is left as it is, with its rows. Its
// migrations need no file here when what ran explains it: its CREATE TABLE ran, and it is there unless a drop ran since.
//
// It runs wrangler from this folder's node_modules (`npm ci` first). Wrangler reads the Cloudflare credentials as it
// always does (`wrangler login`, or CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID). Nothing here imports anything but
// Node itself.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The table a Tangebricks deploy records each applied migration in, with its sha256. */
// Old internal name, kept: renaming would break deployed apps.
export const PIPELINE_MIGRATIONS_TABLE = "_projectx_migrations";
/** Wrangler's default migrations table (wrangler.jsonc's `migrations_table` when set). */
export const DEFAULT_WRANGLER_TABLE = "d1_migrations";

const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MIGRATION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.sql$/;

/** One statement's rows, as `wrangler d1 execute --json` prints them (one entry per statement). */
export interface StatementResult {
  results?: Array<Record<string, unknown>>;
}
/** Runs SQL (one or more statements) on the database and returns each statement's rows. */
export type Execute = (sql: string) => Promise<StatementResult[]>;

export interface MigrationFile {
  /** The file name in migrations/ (what wrangler records). */
  name: string;
  sha256: string;
}
export interface AppliedMigration {
  name: string;
  sha256: string;
  appliedAt: string;
}

/** An entity of src/entities.json, as far as its columns go. */
interface EntityDeclaration {
  name: string;
  fields: Array<{ name: string; type: string }>;
}
/** A column of an entity's table: `needed` when an insert that does not name it fails. */
interface EntityColumn {
  tbl: string;
  col: string;
  needed: number;
}

export interface AdoptionPlan {
  /** Why nothing may be written. Empty when the hand-over may go ahead. */
  problems: string[];
  /** Migrations that ran under Tangebricks and are not yet in wrangler's table: written, in file order. */
  adopt: Array<{ name: string; appliedAt: string }>;
  /** Migrations already in wrangler's table. */
  already: string[];
  /** Files that never ran: `wrangler d1 migrations apply` runs them. */
  pending: string[];
  /** Rows in wrangler's table that name no file here (left as they are). */
  strays: string[];
  /** Tables of entities this folder no longer has (left as they are). */
  leftTables: string[];
}

/** A migration's name without its leading counter: a migration a later brick renumbered has still run. */
export function migrationKey(name: string): string {
  return name.replace(/^\d+_/, "");
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** The SQL migration files of a folder, sorted by name, each with the sha256 of its bytes as they are on disk. */
export function migrationFiles(dir: string): MigrationFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sha256: sha256(readFileSync(join(dir, name))) }));
}

/** The columns of every table an entity can have, in one statement. */
const ENTITY_COLUMNS_SQL =
  "SELECT lower(m.name) AS tbl, lower(c.name) AS col, (c.[notnull] = 1 AND c.dflt_value IS NULL AND c.pk = 0) AS needed " +
  "FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS c WHERE m.type = 'table' AND lower(substr(m.name, 1, 4)) = 'ent_'";

/** The entities whose table has every declared column, and no other one that has to be given. */
function completeEntities(entities: readonly EntityDeclaration[], columns: readonly EntityColumn[]): Set<string> {
  const complete = entities.filter((e) => {
    const has = new Map(columns.filter((c) => c.tbl === `ent_${e.name}`).map((c) => [c.col, Boolean(c.needed)]));
    const fields = e.fields.flatMap((f) => (f.type === "money" ? [f.name, `${f.name}__currency`] : [f.name]));
    const needs = new Set(["id", "workspace_id", "created_at", "updated_at", ...fields]);
    return [...needs].every((c) => has.has(c)) && [...has].every(([c, needed]) => !needed || needs.has(c));
  });
  return new Set(complete.map((e) => e.name));
}

/** The names a deploy gives the change of an entity's table: what it does, the entity (with the column), which time it is. */
const TABLE_CHANGE =
  /^(?:(?:drop_table|create_table)__([a-z][a-z0-9_]*)|(?:add_column|drop_column|widen_column)__([a-z][a-z0-9_]*_[a-z0-9_]+))(?:\.\d+)?\.sql$/;

/**
 * Whether `key` names a change of one of these entities. `notes_archive_x` can be a column of `notes` or of `notes_archive`:
 * each entity of `known` that it can belong to has to be one of them.
 */
function changesOneOf(entities: ReadonlySet<string>, known: ReadonlySet<string>, key: string): boolean {
  const [, table, column] = TABLE_CHANGE.exec(key) ?? [];
  if (table !== undefined) return entities.has(table);
  const owners = column === undefined ? [] : [...known].filter((name) => column.startsWith(`${name}_`));
  return owners.length > 0 && owners.every((name) => entities.has(name));
}

const entityOf = (key: string): string | undefined => /^entity__([a-z][a-z0-9_]*)\.sql$/.exec(key)?.[1];

/**
 * The entities that have no file here and whose table is as the migrations that ran leave it: made once more than dropped
 * when it is there, as often when it is not. `tables` are the entity tables the database has.
 */
function removedEntities(fileKeys: ReadonlySet<string>, applied: readonly AppliedMigration[], tables: ReadonlySet<string>): Set<string> {
  const ran = applied.map((row) => migrationKey(row.name));
  const times = (change: string, name: string) => ran.filter((key) => key.startsWith(`${change}__${name}.`) && TABLE_CHANGE.test(key)).length;
  const removed = new Set<string>();
  for (const key of ran) {
    const name = entityOf(key);
    if (name === undefined || fileKeys.has(key)) continue;
    if (1 + times("create_table", name) - times("drop_table", name) === Number(tables.has(`ent_${name}`))) removed.add(name);
  }
  return removed;
}

/**
 * Decides the hand-over from the files and what both tables hold. `complete` are the entities whose table has the columns
 * it needs (completeEntities), `tables` the entity tables the database has; without them only the files explain what ran.
 * Pure: it reads and writes nothing.
 */
export function planAdoption(
  files: MigrationFile[],
  applied: AppliedMigration[],
  adopted: string[],
  complete: ReadonlySet<string> = new Set(),
  tables?: ReadonlySet<string>,
): AdoptionPlan {
  const problems: string[] = [];
  const byKey = new Map<string, MigrationFile>();
  for (const file of files) {
    if (!MIGRATION_NAME.test(file.name)) problems.push(`migrations/${file.name}: not a plain migration file name`);
    const key = migrationKey(file.name);
    if (byKey.has(key)) problems.push(`migrations/${file.name} and migrations/${byKey.get(key)!.name} are the same migration with two counters`);
    else byKey.set(key, file);
  }
  const removed = tables ? removedEntities(new Set(byKey.keys()), applied, tables) : new Set<string>();
  const explained = new Set([...complete, ...removed]);
  const known = new Set([...explained, ...[...byKey.keys(), ...applied.map((row) => migrationKey(row.name))].flatMap((key) => entityOf(key) ?? [])]);
  const appliedFiles = new Map<string, AppliedMigration>();
  for (const row of applied) {
    const key = migrationKey(row.name);
    const file = byKey.get(key);
    if (!file && (changesOneOf(explained, known, key) || removed.has(entityOf(key) ?? ""))) continue;
    if (!file) {
      problems.push(
        `${row.name} ran on this database but is not in migrations/: this folder is older than the database (eject again from the release the app was deployed with, or a newer one)`,
      );
    } else if (file.sha256 !== row.sha256 && ![...complete].some((name) => key === `entity__${name}.sql`)) {
      problems.push(
        `${row.name} ran with sha256 ${row.sha256}, but migrations/${file.name} has ${file.sha256}: the SQL that ran is not the SQL in this folder (restore the file as it was; a migration that has run must not change)`,
      );
    } else appliedFiles.set(file.name, row);
  }
  const inWrangler = new Set(adopted);
  // Wrangler compares file names. A file renumbered after wrangler recorded it under its old name would run again.
  const wranglerByKey = new Map<string, string>();
  for (const name of adopted) if (!wranglerByKey.has(migrationKey(name))) wranglerByKey.set(migrationKey(name), name);
  const renamed = new Set<string>();
  const plan: AdoptionPlan = { problems, adopt: [], already: [], pending: [], strays: [], leftTables: [] };
  plan.leftTables = [...removed]
    .map((name) => `ent_${name}`)
    .filter((table) => tables?.has(table))
    .sort();
  for (const file of files) {
    const row = appliedFiles.get(file.name);
    const recordedAs = wranglerByKey.get(migrationKey(file.name));
    if (inWrangler.has(file.name)) plan.already.push(file.name);
    else if (recordedAs !== undefined) {
      renamed.add(recordedAs);
      problems.push(
        `migrations/${file.name} is recorded in wrangler's table as ${recordedAs}: it was renumbered after it ran, and wrangler (which compares file names) would run it again. Rename the file back to ${recordedAs}, or, if the new name must stay, rename the row: UPDATE d1_migrations SET name = '${file.name}' WHERE name = '${recordedAs}' (npx wrangler d1 execute <database> --remote --command "...")`,
      );
    } else if (row) plan.adopt.push({ name: file.name, appliedAt: row.appliedAt });
    else plan.pending.push(file.name);
  }
  const names = new Set(files.map((f) => f.name));
  plan.strays = adopted.filter((name) => !names.has(name) && !renamed.has(name)).sort();
  return plan;
}

/** The statement wrangler itself runs to create its migrations table (the same columns, so wrangler reads it as its own). */
export function wranglerTableSql(table: string): string {
  if (!TABLE_NAME.test(table)) throw new Error(`"${table}" is not a plain table name`);
  return `CREATE TABLE IF NOT EXISTS "${table}"(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`;
}

/** The writes of a plan: the table if missing, then one row per adopted migration, never one that is already there. */
export function adoptionSql(table: string, adopt: AdoptionPlan["adopt"]): string {
  const rows = adopt.map((m) => {
    if (!MIGRATION_NAME.test(m.name)) throw new Error(`"${m.name}" is not a plain migration file name`);
    return `(${quote(m.name)}, ${quote(m.appliedAt)})`;
  });
  return [wranglerTableSql(table), ...(rows.length > 0 ? [`INSERT OR IGNORE INTO "${table}" (name, applied_at) VALUES ${rows.join(", ")}`] : [])].join(";\n");
}

const rowsOf = (results: StatementResult[], index: number) => results[index]?.results ?? [];

export interface AdoptOptions {
  execute: Execute;
  files: MigrationFile[];
  /** The app's tables (src/entities.json). */
  entities?: readonly EntityDeclaration[];
  /** Wrangler's migrations table (wrangler.jsonc `migrations_table`, default d1_migrations). */
  table?: string;
  dryRun?: boolean;
  /**
   * Writes nothing; fails when the hand-over is still due or refused. A database with no Tangebricks table passes (wrangler
   * alone migrated it, or nothing has yet).
   */
  check?: boolean;
  log?: (line: string) => void;
}

export interface AdoptResult {
  ok: boolean;
  plan: AdoptionPlan;
  /** Rows written into wrangler's table (0 on a dry run, a refusal, or when everything was handed over already). */
  written: number;
}

/** Reads both tables, plans, and (unless refused or a dry run) writes the hand-over, then reads it back. */
export async function adoptDatabase(options: AdoptOptions): Promise<AdoptResult> {
  const table = options.table ?? DEFAULT_WRANGLER_TABLE;
  const log = options.log ?? ((line: string) => console.log(line));
  if (!TABLE_NAME.test(table)) throw new Error(`"${table}" is not a plain table name`);
  const tables = new Set(
    rowsOf(
      await options.execute(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${quote(PIPELINE_MIGRATIONS_TABLE)}, ${quote(table)})`),
      0,
    ).map((r) => String(r.name)),
  );
  const before = tables.has(table) ? rowsOf(await options.execute(`SELECT name FROM "${table}" ORDER BY id`), 0).map((r) => String(r.name)) : [];
  const empty: AdoptionPlan = { problems: [], adopt: [], already: [], pending: options.files.map((f) => f.name), strays: [], leftTables: [] };
  if (!tables.has(PIPELINE_MIGRATIONS_TABLE)) {
    if (options.check) {
      // Wrangler alone migrated it (or nothing has yet): only a renumbered file can still make wrangler run one again.
      const wranglerOnly = planAdoption(options.files, [], before);
      if (wranglerOnly.problems.length > 0) {
        log(`refused:\n  ${wranglerOnly.problems.join("\n  ")}`);
        return { ok: false, plan: wranglerOnly, written: 0 };
      }
      log(`no ${PIPELINE_MIGRATIONS_TABLE} table: no Tangebricks deploy migrated this database, so no hand-over is due`);
      return { ok: true, plan: empty, written: 0 };
    }
    const problem = `this database has no ${PIPELINE_MIGRATIONS_TABLE} table: no Tangebricks deploy migrated it, so there is nothing to hand over (run npx wrangler d1 migrations apply)`;
    log(`refused: ${problem}`);
    return { ok: false, plan: { ...empty, problems: [problem] }, written: 0 };
  }
  const applied = rowsOf(await options.execute(`SELECT name, sha256, applied_at FROM ${PIPELINE_MIGRATIONS_TABLE} ORDER BY name`), 0).map((r) => ({
    name: String(r.name),
    sha256: String(r.sha256),
    appliedAt: String(r.applied_at ?? ""),
  }));
  let plan = planAdoption(options.files, applied, before);
  if (plan.problems.length > 0) {
    const columns = rowsOf(await options.execute(ENTITY_COLUMNS_SQL), 0).map((r) => ({ tbl: String(r.tbl), col: String(r.col), needed: Number(r.needed) }));
    plan = planAdoption(options.files, applied, before, completeEntities(options.entities ?? [], columns), new Set(columns.map((c) => c.tbl)));
  }
  if (plan.problems.length > 0) {
    log(`refused, nothing written:\n  ${plan.problems.join("\n  ")}`);
    return { ok: false, plan, written: 0 };
  }
  log(
    `${applied.length} migration(s) ran under Tangebricks; ${plan.already.length} already in ${table}, ${plan.adopt.length} to hand over, ${plan.pending.length} never ran (wrangler d1 migrations apply runs them)`,
  );
  for (const name of plan.strays) log(`note: ${table} lists ${name}, which is not in migrations/ (left as it is)`);
  for (const name of plan.leftTables)
    log(
      `note: the table ${name} belongs to no entity of this folder (left as it is, with its rows). If you did not remove that entity in Studio, this folder is older than the database: eject again`,
    );
  if (plan.adopt.length === 0) {
    log("nothing to write: every migration that ran is already in wrangler's table");
    return { ok: true, plan, written: 0 };
  }
  if (options.check) {
    log(
      `the hand-over is due: ${plan.adopt.length} migration(s) ran under Tangebricks and are not in ${table}. Run node scripts/adopt-database.mjs once (with the same --remote or --local) before wrangler d1 migrations apply, or wrangler would run them again`,
    );
    return { ok: false, plan, written: 0 };
  }
  if (options.dryRun) {
    for (const m of plan.adopt) log(`would record ${m.name} (ran ${m.appliedAt})`);
    return { ok: true, plan, written: 0 };
  }
  await options.execute(adoptionSql(table, plan.adopt));
  const after = new Set(rowsOf(await options.execute(`SELECT name FROM "${table}"`), 0).map((r) => String(r.name)));
  const missing = plan.adopt.filter((m) => !after.has(m.name)).map((m) => m.name);
  if (missing.length > 0) {
    log(`the write did not land: ${table} still lacks ${missing.join(", ")}`);
    return { ok: false, plan, written: 0 };
  }
  log(`handed over ${plan.adopt.length} migration(s) to ${table}; wrangler now sees them as applied`);
  return { ok: true, plan, written: plan.adopt.length };
}

export interface WranglerDatabase {
  /** The database's name (wrangler.jsonc `database_name`), which wrangler d1 commands take. */
  database: string;
  /** Its id (wrangler.jsonc `database_id`). */
  databaseId: string;
  migrationsDir: string;
  table: string;
}

/** The tables src/entities.json declares; none when the app has no such file. */
export function readEntities(folder: string): EntityDeclaration[] {
  const path = join(folder, "src", "entities.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as EntityDeclaration[]) : [];
}

/** The first D1 database a wrangler.jsonc declares (or the one named by `database`: its name or binding). */
export function readWranglerDatabase(folder: string, database?: string): WranglerDatabase {
  // Only whole-line comments: the generated wrangler.jsonc has no others (a URL's "//" stays as it is).
  const text = readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const config = JSON.parse(text) as {
    d1_databases?: Array<{ binding?: string; database_name?: string; database_id?: string; migrations_dir?: string; migrations_table?: string }>;
  };
  const all = config.d1_databases ?? [];
  const entry = database ? all.find((d) => d.database_name === database || d.binding === database) : all[0];
  if (!entry?.database_name) throw new Error(database ? `wrangler.jsonc declares no D1 database "${database}"` : "wrangler.jsonc declares no D1 database");
  return {
    database: entry.database_name,
    databaseId: entry.database_id ?? "",
    migrationsDir: entry.migrations_dir ?? "migrations",
    table: entry.migrations_table ?? DEFAULT_WRANGLER_TABLE,
  };
}

/** A D1 database of the account wrangler reaches, as `wrangler d1 list --json` lists it. */
export interface RemoteDatabase {
  uuid: string;
  name: string;
}
export type ListDatabases = () => Promise<RemoteDatabase[]>;

/**
 * Why the database wrangler would write to is not the one wrangler.jsonc names, or undefined when it is: the configured
 * id must exist on the account, under the configured name. A copied id of another database is caught here.
 */
export function wrongDatabase(configured: WranglerDatabase, remote: RemoteDatabase[]): string | undefined {
  if (!configured.databaseId || configured.databaseId === "REPLACE_AT_DEPLOY") return "wrangler.jsonc has no database_id yet";
  const found = remote.find((d) => d.uuid === configured.databaseId);
  if (!found) return `the account has no D1 database with id ${configured.databaseId}`;
  if (found.name !== configured.database)
    return `database_id ${configured.databaseId} is the database "${found.name}", but wrangler.jsonc names "${configured.database}" (database_name)`;
  return undefined;
}

const runWrangler = (folder: string, args: string[]) => {
  const bin = join(folder, "node_modules", "wrangler", "bin", "wrangler.js");
  if (!existsSync(bin)) throw new Error("wrangler is not installed in this folder: run npm ci first");
  const run = spawnSync(process.execPath, [bin, ...args], { cwd: folder, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`wrangler ${args.slice(0, 2).join(" ")} exited ${run.status}: ${(run.stderr || run.stdout || "").trim().slice(-2000)}`);
  const out = run.stdout.trim();
  const start = out.indexOf("[");
  if (start < 0) throw new Error(`wrangler ${args.slice(0, 2).join(" ")} printed no JSON: ${out.slice(0, 500)}`);
  return JSON.parse(out.slice(start)) as unknown;
};

/** Runs SQL through this folder's wrangler (`d1 execute --json --command`). */
export function wranglerExecute(folder: string, database: string, where: "--local" | "--remote"): Execute {
  return async (sql) => runWrangler(folder, ["d1", "execute", database, where, "--json", "--command", sql]) as StatementResult[];
}

/** The account's D1 databases, through this folder's wrangler (`d1 list --json`: reads only). */
export function wranglerListDatabases(folder: string): ListDatabases {
  return async () =>
    (runWrangler(folder, ["d1", "list", "--json"]) as Array<{ uuid?: unknown; name?: unknown }>).map((d) => ({ uuid: String(d.uuid), name: String(d.name) }));
}

const USAGE = "usage: node scripts/adopt-database.mjs (--remote | --local) [--database <name or binding>] [--dry-run | --check] [--force-database]";

/**
 * The command line. `execute` and `listDatabases` replace wrangler (tests); `cwd` is the app's folder (default: the one
 * above this script).
 */
export async function main(
  argv: string[],
  options: { cwd?: string; execute?: Execute; listDatabases?: ListDatabases; log?: (line: string) => void } = {},
): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const where = argv.includes("--remote") ? "--remote" : argv.includes("--local") ? "--local" : undefined;
  const databaseArg = argv.includes("--database") ? argv[argv.indexOf("--database") + 1] : undefined;
  const known = new Set(["--remote", "--local", "--dry-run", "--check", "--force-database", "--database", ...(databaseArg ? [databaseArg] : [])]);
  const unknown = argv.filter((a) => !known.has(a));
  if (!where || (argv.includes("--remote") && argv.includes("--local")) || unknown.length > 0 || (argv.includes("--database") && !databaseArg)) {
    log(unknown.length > 0 ? `unknown argument ${unknown[0]}\n${USAGE}` : USAGE);
    return 2;
  }
  const folder = resolve(options.cwd ?? fileURLToPath(new URL("..", import.meta.url)));
  try {
    const db = readWranglerDatabase(folder, databaseArg);
    log(`database ${db.database} (${where.slice(2)}${where === "--remote" ? `, id ${db.databaseId || "not set"}` : ""}), wrangler table ${db.table}`);
    if (where === "--remote") {
      // Before anything is read or written: the id in wrangler.jsonc must be the database it names.
      const wrong = wrongDatabase(db, await (options.listDatabases ?? wranglerListDatabases(folder))());
      if (wrong && !argv.includes("--force-database")) {
        log(`refused, nothing written: ${wrong}. Fix database_id or database_name in wrangler.jsonc, or pass --force-database if you are sure.`);
        return 1;
      }
      if (wrong) log(`warning: ${wrong}; going ahead because of --force-database`);
    }
    const result = await adoptDatabase({
      execute: options.execute ?? wranglerExecute(folder, db.database, where),
      files: migrationFiles(join(folder, db.migrationsDir)),
      entities: readEntities(folder),
      table: db.table,
      dryRun: argv.includes("--dry-run"),
      check: argv.includes("--check"),
      log,
    });
    return result.ok ? 0 : 1;
  } catch (error) {
    log(`adopt-database failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
