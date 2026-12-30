// Story 14.44: which tables and columns SQL statements leave behind. Studio plans field changes from it, and the fake
// control plane checks the SQL it is given with it, so SQL that a real database refuses fails there too.
import { splitStatements } from "@tangebricks/sdk";

export interface TableColumn {
  /** NOT NULL without a default: an insert that doesn't name the column fails. */
  mustBeGiven: boolean;
  /** How it keeps values, by its declared type; missing when the type says neither. */
  stores?: "text" | "number";
}
/** Per table its columns, all in lower case (SQLite compares names without case). No columns: the table's SQL can't be read. */
export type TableColumns = Map<string, Map<string, TableColumn>>;

const NAME = String.raw`(?:main\.)?("[^"]+"|\`[^\`]+\`|\[[^\]]+\]|\w+)`;
const CREATE = new RegExp(String.raw`^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?${NAME}\s*\(([\s\S]*)\)[\w\s,]*$`, "i");
/** A table whose columns the statement doesn't list: AS SELECT, or a virtual table. */
const CREATE_OTHER = new RegExp(String.raw`^CREATE\s+(?:TEMP\s+|TEMPORARY\s+|VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?${NAME}`, "i");
const DROP_TABLE = new RegExp(String.raw`^DROP\s+TABLE\s+(IF\s+EXISTS\s+)?${NAME}\s*$`, "i");
const ALTER = new RegExp(String.raw`^ALTER\s+TABLE\s+${NAME}\s+([\s\S]+)$`, "i");
const RENAME_TABLE = new RegExp(String.raw`^RENAME\s+TO\s+${NAME}\s*$`, "i");
const RENAME_COLUMN = new RegExp(String.raw`^RENAME\s+(?:COLUMN\s+)?${NAME}\s+TO\s+${NAME}\s*$`, "i");
const ADD_COLUMN = new RegExp(String.raw`^ADD\s+(?:COLUMN\s+)?(${NAME}[\s\S]*)$`, "i");
const DROP_COLUMN = new RegExp(String.raw`^DROP\s+(?:COLUMN\s+)?${NAME}\s*$`, "i");
const COLUMN = new RegExp(`^${NAME}`);
/** Words that can't be a name without quotes; `ALTER TABLE t ADD COLUMN order TEXT` is a syntax error. */
const RESERVED = new Set(
  (
    "add all alter and as autoincrement between case check collate commit constraint create default deferrable delete distinct drop else escape " +
    "except exists foreign from group having in index insert intersect into is isnull join limit not nothing notnull null on or order primary " +
    "references returning select set table then to transaction union unique update using values when where"
  ).split(" "),
);

const plain = (name: string) => name.replace(/^["`[]|["`\]]$/g, "").toLowerCase();
const syntaxError = (name: string) => (RESERVED.has(name.toLowerCase()) ? `near "${name}": syntax error` : null);
/** Comments go, quoted text stays: '--' in a default is not a comment. */
const withoutComments = (sql: string) =>
  sql.replace(/('(?:[^']|'')*'|"[^"]*"|`[^`]*`|\[[^\]]*\])|\/\*[\s\S]*?\*\/|--[^\n]*/g, (_all, quoted?: string) => quoted ?? " ").trim();

/** Splits a table's body at its commas, outside brackets and quotes. */
function clauses(body: string): string[] {
  const out: string[] = [""];
  let depth = 0;
  let quote = "";
  for (const ch of body) {
    if (quote) quote = ch === quote ? "" : quote;
    else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0 && !quote) out.push("");
    else out[out.length - 1] += ch;
  }
  return out.map((c) => c.trim()).filter(Boolean);
}

function columnOf(definition: string): [string, TableColumn] | null {
  if (/^(CONSTRAINT\s|PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE\s*\(|CHECK\s*\()/i.test(definition)) return null;
  const name = definition.match(COLUMN)?.[1];
  if (!name) return null;
  const type = definition.slice(name.length).match(/^\s*(\w*)/)![1]!;
  const stores = /INT|REAL|FLOA|DOUB|NUM|DEC|BOOL/i.test(type) ? "number" : /CHAR|CLOB|TEXT/i.test(type) ? "text" : undefined;
  let rest = definition.slice(name.length).replace(/'[^']*'/g, "''");
  while (/\([^()]*\)/.test(rest)) rest = rest.replace(/\([^()]*\)/g, " ");
  return [plain(name), { mustBeGiven: /\bNOT\s+NULL\b/i.test(rest) && !/\bDEFAULT\b/i.test(rest), ...(stores ? { stores } : {}) }];
}

/** The columns of one CREATE TABLE statement, or null when it can't be read. */
function columnsOfCreate(statement: string): Map<string, TableColumn> | null {
  const create = withoutComments(statement).match(CREATE);
  if (!create) return null;
  const columns = new Map(
    clauses(create[3]!)
      .map(columnOf)
      .filter((c) => c !== null),
  );
  return columns.size > 0 ? columns : null;
}

/**
 * Does to `tables` what the statement does to a database. Answers the error SQLite would give (nothing is changed then),
 * or null. Statements that make or change no table are not looked at.
 */
function runStatement(tables: TableColumns, raw: string): string | null {
  const statement = withoutComments(raw);
  const create = statement.match(CREATE);
  if (create) {
    const table = plain(create[2]!);
    if (tables.has(table)) return create[1] ? null : `table ${table} already exists`;
    tables.set(table, columnsOfCreate(statement) ?? new Map());
    return null;
  }
  const other = statement.match(CREATE_OTHER);
  if (other) {
    if (!tables.has(plain(other[1]!))) tables.set(plain(other[1]!), new Map());
    return null;
  }
  const dropTable = statement.match(DROP_TABLE);
  if (dropTable) return tables.delete(plain(dropTable[2]!)) || dropTable[1] ? null : `no such table: ${plain(dropTable[2]!)}`;
  const alter = statement.match(ALTER);
  if (!alter) return null;
  const table = plain(alter[1]!);
  const change = alter[2]!.trim();
  const reserved = syntaxError(alter[1]!);
  if (reserved) return reserved;
  if (/^(ALTER|MODIFY|CHANGE)\b/i.test(change)) return `near "${change.split(/\s/)[0]}": syntax error`;
  const columns = tables.get(table);
  if (!columns) return `no such table: ${table}`;

  const renameTable = change.match(RENAME_TABLE);
  if (renameTable) {
    const to = plain(renameTable[1]!);
    if (tables.has(to)) return `there is already another table or index with this name: ${to}`;
    tables.delete(table);
    tables.set(to, columns);
    return null;
  }
  if (columns.size === 0) return null;
  const renameColumn = change.match(RENAME_COLUMN);
  if (renameColumn) {
    const column = columns.get(plain(renameColumn[1]!));
    if (!column) return `no such column: ${renameColumn[1]}`;
    columns.delete(plain(renameColumn[1]!));
    columns.set(plain(renameColumn[2]!), column);
    return null;
  }
  const add = change.match(ADD_COLUMN);
  if (add) {
    const [name, column] = columnOf(add[1]!) ?? [plain(add[2]!), { mustBeGiven: false }];
    if (syntaxError(add[2]!)) return syntaxError(add[2]!);
    if (columns.has(name)) return `duplicate column name: ${name}`;
    columns.set(name, column);
    return null;
  }
  const drop = change.match(DROP_COLUMN);
  if (drop) return syntaxError(drop[1]!) ?? (columns.delete(plain(drop[1]!)) ? null : `no such column: ${drop[1]}`);
  return `near "${change.split(/\s/)[0]}": syntax error`;
}

/** Runs a migration's statements on `tables` and answers the first error; the statements after it still run. */
export function runOnTables(tables: TableColumns, sql: string): string | null {
  let first: string | null = null;
  for (const statement of splitStatements(sql)) {
    const error = runStatement(tables, statement);
    first ??= error;
  }
  return first;
}

/** The tables a database's own CREATE statements describe; one that can't be read has no columns. */
export function tablesOf(createSql: Readonly<Record<string, string>>): TableColumns {
  const tables: TableColumns = new Map();
  for (const [table, sql] of Object.entries(createSql)) {
    tables.set(table.toLowerCase(), columnsOfCreate(sql) ?? new Map());
  }
  return tables;
}

/** A CREATE statement per table with its column names, for the fake control plane. */
export function createSqlOf(tables: TableColumns): Record<string, string> {
  return Object.fromEntries(
    [...tables].map(([table, columns]) => [
      table,
      `CREATE TABLE "${table}" (${[...columns].map(([name, c]) => `"${name}"${c.stores === "text" ? " TEXT" : c.stores ? " NUMERIC" : ""}${c.mustBeGiven ? " NOT NULL" : ""}`).join(", ")})`,
    ]),
  );
}
