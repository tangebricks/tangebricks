// Story 14.51: the rules a column of an entity's table enforces, read from its definition, and the SQL that gives it wider ones.
//
// SQLite can't change a column's CHECK or NOT NULL. A new column gets the wider rule, the values are copied into it, and it
// takes the old one's name. The table itself stays: D1 enforces foreign keys, so dropping a table to make it anew could take
// rows of other tables with it. The wider rule takes what the database takes now and what the app takes: every value that is
// there fits, and code from before the change still runs. NOT NULL can't be given to an added column, so the app alone asks
// for the value from then on.
import { cleanSqlIdentifier } from "./migration-lint.ts";
import { migrationKey } from "./migration-key.ts";

/** What a column takes; `other` is a CHECK Studio did not write, or a constraint it can't give to a new column. */
type Accepts =
  | { kind: "any" | "date" | "id" | "amount" | "other" }
  | { kind: "values" | "currency"; values: string[] }
  | { kind: "text"; max: number }
  | { kind: "number"; min?: number; max?: number };

export interface ColumnRule {
  type: string;
  notNull: boolean;
  /** Its default as written. */
  default?: string;
  accepts: Accepts;
}

/** The new column until it has the old one's name. A field's name never starts with an underscore. */
export const temporary = (column: string) => `_new_${column}`;

/** The table, name and type of the column that an ALTER TABLE ... ADD COLUMN adds. */
export function addedColumn(statement: string): { table: string; column: string; type: string } | null {
  const m = statement.match(/^ALTER\s+TABLE\s+(\S+)\s+ADD\s+(?:COLUMN\s+)?(\S+)\s+(\w+)/i);
  return m && { table: cleanSqlIdentifier(m[1]!), column: cleanSqlIdentifier(m[2]!), type: m[3]!.toUpperCase() };
}

/** The index after the bracket that closes the one at `from`; quoted text is skipped. */
function closing(sql: string, from: number): number {
  let depth = 0;
  let quote = "";
  for (let i = from; i < sql.length; i++) {
    const ch = sql[i]!;
    if (quote) quote = ch === quote ? "" : quote;
    else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")" && --depth === 0) return i + 1;
  }
  return sql.length;
}

const strings = (list: string) => [...list.matchAll(/'(\w+)'/g)].map((m) => m[1]!);
const LIST = String.raw`\(('\w+'(?:, ?'\w+')*)\)`;

/** What a CHECK of columnDefinitions (the SDK) takes; every other text is `other`. */
function accepted(check: string, column: string): Accepts {
  const text = check.replace(/\s+/g, " ").replace(/^\( | \)$/g, (b) => b.trim());
  const own = (pattern: string) => text.match(new RegExp(`^\\(${pattern.replaceAll("COL", `"?${column}"?`)}\\)$`, "i"));
  let m = own(String.raw`length\(COL\) <= (\d+)`);
  if (m) return { kind: "text", max: Number(m[1]) };
  if (own(String.raw`length\(COL\) = 36`)) return { kind: "id" };
  if (own(String.raw`COL IS date\(COL\)`)) return { kind: "date" };
  if (own(String.raw`typeof\(COL\) IN \('integer', 'null'\)`)) return { kind: "amount" };
  if (own(String.raw`COL IN \(0, 1\)`)) return { kind: "number", min: 0, max: 1 };
  if ((m = own(`COL IN ${LIST}`))) return { kind: "values", values: strings(m[1]!) };
  const amount = column.replace(/__currency$/, "");
  if ((m = own(String.raw`COL IN ${LIST} AND \(\("?${amount}"? IS NULL\) = \(COL IS NULL\)\)`))) return { kind: "currency", values: strings(m[1]!) };
  m = own(String.raw`(?:COL >= (-?\d+))?(?: AND )?(?:COL <= (-?\d+))?`);
  if (m && (m[1] ?? m[2]) !== undefined) return { kind: "number", ...(m[1] ? { min: Number(m[1]) } : {}), ...(m[2] ? { max: Number(m[2]) } : {}) };
  return { kind: "other" };
}

/** The rule in a column's definition, `"name" TYPE ...`. */
export function columnRule(definition: string): ColumnRule {
  const head = definition
    .trim()
    .match(/^("[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)\s*((?!(?:NOT|DEFAULT|CHECK|UNIQUE|PRIMARY|REFERENCES|COLLATE|GENERATED|AS|CONSTRAINT|NULL)\b)[A-Za-z]\w*)?/i);
  const column = cleanSqlIdentifier(head?.[1] ?? "");
  const rule: ColumnRule = { type: head?.[2] ?? "", notNull: false, accepts: { kind: "any" } };
  let rest = definition
    .trim()
    .slice(head?.[0].length ?? 0)
    .trim();
  while (rest) {
    const check = rest.match(/^CHECK\s*(?=\()/i);
    const plain = rest.match(/^(?:(NOT\s+NULL)|DEFAULT\s+('(?:[^']|'')*'|[-+]?\d+(?:\.\d+)?|NULL))(?=\s|$)/i);
    if (check && rule.accepts.kind === "any") {
      const end = closing(rest, check[0].length);
      rule.accepts = accepted(rest.slice(check[0].length, end), column);
      rest = rest.slice(end).trim();
    } else if (plain) {
      if (plain[1]) rule.notNull = true;
      else rule.default = plain[2]!;
      rest = rest.slice(plain[0].length).trim();
    } else {
      // The NOT NULL still counts when something else can't be read.
      return { ...rule, notNull: rule.notNull || /\bNOT\s+NULL\b/i.test(rest.replace(/\([\s\S]*\)|'[^']*'/g, "")), accepts: { kind: "other" } };
    }
  }
  return rule;
}

/** The longest text it takes. */
const longest = (a: Accepts): number =>
  a.kind === "text" ? a.max : a.kind === "values" ? Math.max(...a.values.map((v) => v.length)) : a.kind === "date" ? 10 : a.kind === "id" ? 36 : Infinity;
const low = (a: Accepts) => (a.kind === "number" ? (a.min ?? -Infinity) : -Infinity);
const high = (a: Accepts) => (a.kind === "number" ? (a.max ?? Infinity) : Infinity);
const isNumber = (a: Accepts) => a.kind === "number";

/** Whether a column that takes `there` takes every value that `wanted` takes. Not known (`other`): no. */
function takes(there: Accepts, wanted: Accepts): boolean {
  if (there.kind === "any") return true;
  if (there.kind === "other" || wanted.kind === "other") return false;
  if ((there.kind === "values" || there.kind === "currency") && there.kind === wanted.kind) return wanted.values.every((v) => there.values.includes(v));
  if (there.kind === "text") return longest(wanted) <= there.max;
  if (isNumber(there)) return low(wanted) >= low(there) && high(wanted) <= high(there);
  return there.kind === wanted.kind;
}

/** Takes what either takes. */
function both(a: Accepts, b: Accepts): Accepts {
  if (takes(a, b)) return a;
  if (takes(b, a)) return b;
  if ((a.kind === "values" || a.kind === "currency") && a.kind === b.kind) return { kind: a.kind, values: [...new Set([...a.values, ...b.values])] };
  const max = Math.max(longest(a), longest(b));
  if (max !== Infinity) return { kind: "text", max };
  if (!isNumber(a) || !isNumber(b)) return { kind: "any" };
  const [min, top] = [Math.min(low(a), low(b)), Math.max(high(a), high(b))];
  if (min === -Infinity && top === Infinity) return { kind: "any" };
  return { kind: "number", ...(min === -Infinity ? {} : { min }), ...(top === Infinity ? {} : { max: top }) };
}

/** Whether the database refuses something the app takes: a value, or none. */
export const stricter = (database: ColumnRule, app: ColumnRule): boolean => (database.notNull && !app.notNull) || !takes(database.accepts, app.accepts);

/** Whether a new column can have the wider rule of both: all of the old one is understood, and its default fits. */
export function widerRule(database: ColumnRule, app: ColumnRule): ColumnRule | null {
  if (database.accepts.kind === "other") return null;
  const accepts = both(database.accepts, app.accepts);
  const given = database.default;
  if (given !== undefined && !/^NULL$/i.test(given)) {
    const text = given.replace(/^'|'$/g, "").replaceAll("''", "'");
    const fits =
      accepts.kind === "any" ||
      (accepts.kind === "values" && accepts.values.includes(text)) ||
      (accepts.kind === "text" && text.length <= accepts.max) ||
      (accepts.kind === "number" && Number(text) >= low(accepts) && Number(text) <= high(accepts));
    if (!fits) return null;
  }
  return { ...database, notNull: false, accepts };
}

function definition(column: string, amount: string, rule: ColumnRule): string {
  const name = `"${column}"`;
  const a = rule.accepts;
  const list = (values: string[]) => values.map((v) => `'${v}'`).join(", ");
  const checks: string[] = [];
  if (a.kind === "text") checks.push(`length(${name}) <= ${a.max}`);
  if (a.kind === "id") checks.push(`length(${name}) = 36`);
  if (a.kind === "date") checks.push(`${name} IS date(${name})`);
  if (a.kind === "amount") checks.push(`typeof(${name}) IN ('integer', 'null')`);
  if (a.kind === "values") checks.push(`${name} IN (${list(a.values)})`);
  if (a.kind === "currency") checks.push(`${name} IN (${list(a.values)}) AND (("${amount}" IS NULL) = (${name} IS NULL))`);
  if (a.kind === "number" && a.min !== undefined) checks.push(`${name} >= ${a.min}`);
  if (a.kind === "number" && a.max !== undefined) checks.push(`${name} <= ${a.max}`);
  return `${name}${rule.type ? ` ${rule.type}` : ""}${rule.default === undefined ? "" : ` DEFAULT ${rule.default}`}${checks.length > 0 ? ` CHECK (${checks.join(" AND ")})` : ""}`;
}

/** What reads the columns and has to be away while they change. It comes back as it was. */
export interface SetAside {
  name: string;
  kind: string;
  sql: string;
  /** A try that stopped half-way took it away already. */
  lost?: boolean;
}

const lines = (comment: string, statements: string[]) => [`-- ${comment}`, ...statements.map((s) => `${s};`)].join("\n");
const inOrder = (aside: readonly SetAside[], ...kinds: string[]) =>
  kinds.flatMap((kind) => aside.filter((o) => o.kind === kind).sort((a, b) => (a.name < b.name ? -1 : 1)));
/** A view takes its own triggers with it, so those go before it and come back after it. */
const around = (aside: readonly SetAside[], statements: string[]) => [
  ...inOrder(aside, "TRIGGER", "INDEX", "VIEW")
    .filter((o) => !o.lost)
    .map((o) => `DROP ${o.kind} "${o.name}"`),
  ...statements,
  ...inOrder(aside, "VIEW", "INDEX", "TRIGGER").map((o) => o.sql),
];

/** Brings back what a try that stopped at its very end had set aside. */
export const restoreSql = (table: string, field: string, lost: readonly SetAside[]): string =>
  lines(
    `The last deploy stopped while "${field}" of "${table.replace(/^ent_/, "")}" was changed. What it had set aside comes back. Nothing is deleted.`,
    around(lost, []),
  );

/**
 * Gives a field's columns their wider rules. The amount of money comes before its currency, whose CHECK reads it: that is why
 * both are copied at once, and dropped in the other order. `leftOver` are temporary columns of a try that stopped before the
 * old column was gone: the old one has the values, so they are made anew.
 */
export function widenSql(
  table: string,
  field: string,
  columns: ReadonlyArray<{ column: string; rule: ColumnRule }>,
  aside: readonly SetAside[],
  leftOver: readonly string[] = [],
): string {
  const alter = `ALTER TABLE "${table}"`;
  const names = columns.map((c) => c.column);
  return lines(
    `"${field}" of "${table.replace(/^ent_/, "")}" takes more values. They are copied into a new column that takes the old one's place. Nothing is deleted.`,
    around(aside, [
      ...[...leftOver].reverse().map((c) => `${alter} DROP COLUMN "${c}"`),
      ...columns.map((c) => `${alter} ADD COLUMN ${definition(temporary(c.column), temporary(names[0]!), c.rule)}`),
      `UPDATE "${table}" SET ${names.map((c) => `"${temporary(c)}" = "${c}"`).join(", ")}`,
      ...[...names].reverse().map((c) => `${alter} DROP COLUMN "${c}"`),
      ...names.map((c) => `${alter} RENAME COLUMN "${temporary(c)}" TO "${c}"`),
    ]),
  );
}

/** Ends a try that stopped once an old column was gone: the temporary columns have every value. `old` are those still there. */
export function finishSql(table: string, field: string, names: readonly string[], old: readonly string[], aside: readonly SetAside[]): string {
  const alter = `ALTER TABLE "${table}"`;
  return lines(
    `The last deploy stopped while "${field}" of "${table.replace(/^ent_/, "")}" was changed. Its values are in a new column, which gets its name now.`,
    around(aside, [...[...old].reverse().map((c) => `${alter} DROP COLUMN "${c}"`), ...names.map((c) => `${alter} RENAME COLUMN "${temporary(c)}" TO "${c}"`)]),
  );
}

/**
 * Whether a migration is one of the above, by its name and its statements: older code runs on what it leaves, since the
 * columns keep their names and take everything they took. What is set aside has to come back as part of it.
 */
export function onlyWidens(name: string, statements: readonly string[]): boolean {
  const base = migrationKey(name).match(/^widen_column__(\w+)(?:\.\d+)?\.sql$/)?.[1];
  const table = (statements.find((s) => /^(ALTER|UPDATE)/.test(s)) ?? "").match(/^(?:ALTER TABLE|UPDATE) "ent_(\w+)" /)?.[1];
  if (!base || !table || !base.startsWith(`${table}_`)) return false;
  const field = base.slice(table.length + 1);
  const column = `(?:${field}|${field}__currency)`;
  const own = [
    new RegExp(
      `^ALTER TABLE "ent_${table}" (?:DROP COLUMN "(?:_new_)?${column}"|ADD COLUMN "_new_${column}" [^;]*|RENAME COLUMN "_new_(${column})" TO "\\1")$`,
    ),
    new RegExp(`^UPDATE "ent_${table}" SET "_new_(${column})" = "\\1"(?:, "_new_(${column})" = "\\2")?$`),
  ];
  const gone: string[] = [];
  const back: string[] = [];
  for (const statement of statements) {
    if (own.some((pattern) => pattern.test(statement))) continue;
    const drop = statement.match(/^DROP (?:INDEX|TRIGGER|VIEW) "([^"]+)"$/);
    const create = statement.match(/^CREATE (?:UNIQUE INDEX|INDEX|TRIGGER|VIEW) ("[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)/i);
    if (drop) gone.push(drop[1]!.toLowerCase());
    else if (create) back.push(cleanSqlIdentifier(create[1]!).toLowerCase());
    else return false;
  }
  // The values were copied before their column went; without a new column, the one that has them only gets its name.
  const at = (pattern: RegExp) => statements.findIndex((s) => pattern.test(s));
  const [added, copied, dropped] = [at(/ ADD COLUMN /), at(/^UPDATE /), at(/ DROP COLUMN "(?!_new_)/)];
  if (added !== -1 && (copied < added || dropped < copied)) return false;
  return JSON.stringify(gone.sort()) === JSON.stringify(back.sort()) && statements.some((s) => / RENAME COLUMN /.test(s));
}
