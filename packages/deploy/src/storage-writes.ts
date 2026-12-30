// Story 14.15: which SQL can make a sandbox's database larger, so that its storage limit is checked before it runs.

/** Strings, quoted names and comments: what stands in them is never a keyword. */
const QUOTED_OR_COMMENT = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;

/** The text outside every pair of brackets. */
function outsideBrackets(sql: string): string {
  let depth = 0;
  let out = "";
  for (const char of sql) {
    if (char === "(") depth += 1;
    if (depth === 0) out += char;
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      out += " ";
    }
  }
  return out;
}

/** Whether one statement writes rows: by its own verb, which a `WITH ...` before it does not change. */
function writesRows(statement: string): boolean {
  if (/^CREATE\b/i.test(statement)) return /^CREATE\s+(?:TEMP\w*\s+)?TABLE\b.*\bAS\b/is.test(statement);
  return /^(?:INSERT|UPDATE|REPLACE)\b/i.test(statement) || /^WITH\b.*\b(?:INSERT|UPDATE|REPLACE\s+INTO)\b/is.test(statement);
}

/**
 * Whether any statement of `sql` inserts or updates rows. Reading, deleting and creating an empty table or a
 * trigger don't (a trigger with a `CASE ... END;` in it is taken for a write: refused, never missed).
 */
export function addsToStorage(sql: string): boolean {
  return outsideBrackets(sql.replace(QUOTED_OR_COMMENT, (text) => (/^[-/]/.test(text) ? " " : " q ")))
    .replace(/\bCREATE\s+(?:TEMP\w*\s+)?TRIGGER\b[\s\S]*?\bEND\s*(?:;|$)/gi, ";")
    .split(";")
    .some((statement) => writesRows(statement.trim()));
}
