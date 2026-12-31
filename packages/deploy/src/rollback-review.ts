// Story 6.4, honest rollback: what a rollback does to the data, said before it runs.
//
// A rollback puts the previous Worker build back (code). It never runs generated "down" SQL: the database keeps every
// migration it has. Because destructive migrations are blocked at deploy, the schema normally only grows, so older code
// runs on a schema with newer, additive-only tables or columns. "Additive" is an allowlist (additiveStatement): anything
// not recognised as additive makes the code-only rollback refused, since the older code would run on a schema it does not
// know. A target whose migrations the live database does not have (a roll forward after a data restore) is refused too:
// its code would run without them, so it is deployed forward instead. Restoring the data is opt-in: D1 Time Travel goes
// back to the bookmark taken before the migrations of the deployment being undone, and every write made since that
// bookmark is lost. The loss window is stated in plain words before anything runs.
import { splitStatements } from "@tangebricks/sdk";
import { onlyWidens } from "./field-rules.ts";
import { AppliedMigrationSet, migrationKey } from "./migration-key.ts";
import { cleanSqlIdentifier } from "./migration-lint.ts";

/** One migration the live database holds that the rollback target's deployment did not. */
export interface RollbackSchemaMigration {
  name: string;
  /** True when every statement is on the additive allowlist: older code still runs on the schema. */
  additive: boolean;
  /** Why it is not purely additive (the first statement off the allowlist, or its SQL is not on record). */
  reason?: string;
}

/** Whether older code can run on the current schema, and the plain sentence the plan shows. */
export interface RollbackSchemaReview {
  /** In the order they ran. */
  migrationsSinceTarget: RollbackSchemaMigration[];
  /** The target deployment's migrations the live database does not have (keyed); non-empty refuses the rollback. */
  targetMigrationsMissing: string[];
  /** False when any migration since the target is not purely additive: then only a rollback with the data restore runs. */
  codeOnlyAllowed: boolean;
  /** False when the target needs migrations the database does not have: no rollback runs; deploy it forward instead. */
  rollbackAllowed: boolean;
  /** What the code rollback does to the schema, in one or two sentences. */
  note: string;
}

export interface RollbackSchemaSide {
  appliedMigrations: string[];
  appliedMigrationSql?: Record<string, string>;
}

const NAME = String.raw`([\w."\`\[\]]+)`;
const CREATE_TABLE = new RegExp(String.raw`^CREATE\s+TABLE\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}`, "i");
const CREATE_INDEX = new RegExp(String.raw`^CREATE\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}\s+ON\s+${NAME}`, "i");
const ADD_COLUMN = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+ADD\s+(?:COLUMN\s+)?${NAME}\s*([\s\S]*)$`, "i");
const INSERT_INTO = new RegExp(String.raw`^INSERT\s+INTO\s+${NAME}`, "i");

/** The tables a list of migrations creates (CREATE TABLE names). */
function tablesCreatedBy(sqls: string[]): Set<string> {
  const tables = new Set<string>();
  for (const sql of sqls)
    for (const stmt of splitStatements(sql)) {
      const m = stripComments(stmt).match(CREATE_TABLE);
      if (m) tables.add(cleanSqlIdentifier(m[2]!).toLowerCase());
    }
  return tables;
}

function stripComments(stmt: string): string {
  return stmt
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
}

/**
 * Story 6.4: the additive allowlist. A statement is additive only when it is one of: a CREATE TABLE with a new name; a
 * CREATE INDEX that is not UNIQUE; an ADD COLUMN that is nullable or has a DEFAULT, with no CHECK, REFERENCES, UNIQUE,
 * PRIMARY KEY or GENERATED clause (Studio's own fields apart: addsOwnField); a plain INSERT INTO a table this same migration created. Everything else (RENAME,
 * DROP of anything, UNIQUE indexes, triggers, views, REPLACE, INSERT OR ..., UPDATE, DELETE) is not. Returns the reason, or
 * null when additive. `known` holds the tables that exist before the statement; `createdHere` those this migration made.
 */
function additiveStatement(raw: string, known: Set<string>, createdHere: Set<string>): string | null {
  const stmt = stripComments(raw);
  if (stmt === "" || stmt === ";") return null;
  const shown = stmt.replace(/\s+/g, " ").slice(0, 80);
  const refused = `statement not recognised as additive: ${shown}`;
  let m: RegExpMatchArray | null;
  if ((m = stmt.match(CREATE_TABLE))) {
    const table = cleanSqlIdentifier(m[2]!).toLowerCase();
    if (known.has(table)) return `CREATE TABLE ${table}: the table already exists, so this is not a new table (${refused})`;
    known.add(table);
    createdHere.add(table);
    return null;
  }
  if ((m = stmt.match(CREATE_INDEX))) return null;
  if ((m = stmt.match(ADD_COLUMN))) {
    const rest = m[3] ?? "";
    if (/\b(CHECK|REFERENCES|UNIQUE|PRIMARY\s+KEY|GENERATED|AS\s*\()/i.test(rest)) return refused;
    if (/\bNOT\s+NULL\b/i.test(rest) && !/\bDEFAULT\b/i.test(rest)) return `${refused} (NOT NULL with no DEFAULT)`;
    return null;
  }
  if ((m = stmt.match(INSERT_INTO))) {
    const table = cleanSqlIdentifier(m[1]!).toLowerCase();
    return createdHere.has(table) ? null : `${refused} (an INSERT into a table this migration did not create)`;
  }
  return refused;
}

// The two forms in which Studio adds a field whose column has a CHECK (columnDefinitions in the SDK): one that reads only the
// new column, for a date, a long text, a relation and the amount of money; and the currency of money, which reads both.
const OWN_FIELD =
  /^ALTER TABLE "ent_(\w+)" ADD COLUMN "(\w+)" (?:TEXT CHECK \((?:"\2" IS date\("\2"\)|length\("\2"\) (?:<= \d+|= 36))\)|INTEGER CHECK \(typeof\("\2"\) IN \('integer', 'null'\)\));?$/;
const OWN_CURRENCY =
  /^ALTER TABLE "ent_(\w+)" ADD COLUMN "(\w+)__currency" TEXT CHECK \("\2__currency" IN \('[A-Z]{3}'(?:, '[A-Z]{3}')*\) AND \(\("\2" IS NULL\) = \("\2__currency" IS NULL\)\)\);?$/;

/**
 * Story 14.15: true for a field that Studio itself added, by the migration's name and its exact SQL. Older code never writes
 * the new column, so it stays NULL and its CHECK holds. That of a currency reads the amount as well, which older code may write
 * if it was there before: `added` holds the fields that are new since the target, and only with one of those it is safe.
 */
function addsOwnField(name: string, raw: string, added: Set<string>): boolean {
  const stmt = raw.trim();
  const field = stmt.match(OWN_FIELD);
  const [, entity, column] = field ?? stmt.match(OWN_CURRENCY) ?? [];
  if (entity === undefined || column === undefined) return false;
  const base = `add_column__${entity}_${column}${field ? "" : "__currency"}`;
  if (!migrationKey(name).startsWith(base) || !/^(?:\.\d+)?\.sql$/.test(migrationKey(name).slice(base.length))) return false;
  if (field) added.add(`${entity}.${column}`);
  return added.has(`${entity}.${column}`);
}

/**
 * Compares what the live database holds (`current`) with what the target deployment's database held (`target`). Keyed:
 * a migration renumbered by a later brick migration is the same migration, not a newer one.
 */
export function reviewRollbackSchema(current: RollbackSchemaSide, target: RollbackSchemaSide): RollbackSchemaReview {
  const targetSet = new AppliedMigrationSet(target.appliedMigrations);
  const currentSet = new AppliedMigrationSet(current.appliedMigrations);
  const sqlOf = (name: string) => current.appliedMigrationSql?.[name] ?? target.appliedMigrationSql?.[name];
  // the tables that existed at the target: those its migrations created
  const known = tablesCreatedBy(target.appliedMigrations.map(sqlOf).filter((s): s is string => typeof s === "string"));
  const migrationsSinceTarget: RollbackSchemaMigration[] = [];
  const fieldsAdded = new Set<string>();
  for (const name of current.appliedMigrations) {
    if (targetSet.has(name)) continue;
    const sql = current.appliedMigrationSql?.[name];
    if (sql === undefined) {
      migrationsSinceTarget.push({ name, additive: false, reason: "its SQL is not on record, so it cannot be shown to only add" });
      continue;
    }
    const createdHere = new Set<string>();
    let reason: string | null = null;
    const statements = splitStatements(sql);
    // Story 14.51: a field's wider rule takes everything the older code writes.
    for (const stmt of onlyWidens(name, statements) ? [] : statements) {
      reason = addsOwnField(name, stmt, fieldsAdded) ? null : additiveStatement(stmt, known, createdHere);
      if (reason) break;
    }
    // later migrations see this one's tables even when it was refused
    for (const t of tablesCreatedBy([sql])) known.add(t);
    migrationsSinceTarget.push(reason ? { name, additive: false, reason } : { name, additive: true });
  }
  // The same name can stand for other SQL in another account: then the target's own did not run here.
  const ranHere = new Map(current.appliedMigrations.map((name) => [migrationKey(name), current.appliedMigrationSql?.[name]]));
  const ranOther = (name: string) => {
    const sql = target.appliedMigrationSql?.[name];
    return sql !== undefined && ranHere.get(migrationKey(name)) !== sql;
  };
  const targetMigrationsMissing = target.appliedMigrations.filter((name) => !currentSet.has(name) || ranOther(name));
  const blocking = migrationsSinceTarget.filter((m) => !m.additive);
  const names = (list: RollbackSchemaMigration[]) => list.map((m) => m.name).join(", ");
  const note =
    targetMigrationsMissing.length > 0
      ? `This rollback is refused: the target deployment ran ${targetMigrationsMissing.length} migration(s) the database does not have now (${targetMigrationsMissing.join(", ")}), so its code would run without them. Deploy that revision forward instead: a deploy takes a bookmark and runs them.`
      : migrationsSinceTarget.length === 0
        ? "No migration ran since the target deployment: the code goes back and the data is kept as it is."
        : blocking.length === 0
          ? `The data is kept. The older code runs on the current schema, which has ${migrationsSinceTarget.length} newer migration(s) (${names(migrationsSinceTarget)}); they only add, so the older code still works on it.`
          : `A code-only rollback is refused: ${blocking.map((m) => `${m.name} is not purely additive (${m.reason})`).join("; ")}. The older code would run on a schema it does not know. Restore the data to the snapshot taken before these migrations as well, or deploy a fix forward.`;
  return {
    migrationsSinceTarget,
    targetMigrationsMissing,
    codeOnlyAllowed: blocking.length === 0 && targetMigrationsMissing.length === 0,
    rollbackAllowed: targetMigrationsMissing.length === 0,
    note,
  };
}

/**
 * D1 Time Travel keeps 30 days on the Workers Paid plan and 7 days on the Workers Free plan
 * (https://developers.cloudflare.com/d1/reference/time-travel/). A bookmark older than that cannot be restored.
 */
export const D1_TIME_TRAVEL_RETENTION_DAYS = { paid: 30, free: 7 } as const;

/** Story 6.4 review: a bookmark this close to the 30-day limit counts as expired (it could lapse mid-rollback). */
const D1_TIME_TRAVEL_RETENTION_MARGIN_MINUTES = 60;

/** The loss window of a data restore to a bookmark taken at `takenAt`. */
export interface DataRestoreWindow {
  /** When the bookmark was taken (ISO). */
  takenAt: string;
  /** Whole minutes between then and now. */
  minutesAgo: number;
  /** "about 37 minutes ago". */
  ago: string;
  /** "Restoring data loses every write made since 14:02 UTC on 2026-11-30 (about 37 minutes ago)." */
  sentence: string;
  /** Past the Workers Paid plan's retention, less a one-hour margin: no plan can restore it. */
  expired: boolean;
  /** Past the Workers Free plan's retention (only a Workers Paid account still has it): unverified until Cloudflare confirms. */
  pastFreePlanRetention: boolean;
}

function agoText(minutes: number): string {
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 90) return `about ${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `about ${hours} hours ago`;
  return `about ${Math.round(hours / 24)} days ago`;
}

export function describeDataRestoreWindow(takenAt: string, nowMs: number): DataRestoreWindow {
  const at = new Date(takenAt);
  const takenMs = at.getTime();
  if (Number.isNaN(takenMs)) throw new Error(`"${takenAt}" is not a time`);
  const minutesAgo = Math.max(0, Math.floor((nowMs - takenMs) / 60_000));
  const ago = agoText(minutesAgo);
  const iso = at.toISOString();
  const day = 24 * 60;
  return {
    takenAt: iso,
    minutesAgo,
    ago,
    sentence: `Restoring data loses every write made since ${iso.slice(11, 16)} UTC on ${iso.slice(0, 10)} (${ago}).`,
    expired: minutesAgo > D1_TIME_TRAVEL_RETENTION_DAYS.paid * day - D1_TIME_TRAVEL_RETENTION_MARGIN_MINUTES,
    pastFreePlanRetention: minutesAgo > D1_TIME_TRAVEL_RETENTION_DAYS.free * day,
  };
}
