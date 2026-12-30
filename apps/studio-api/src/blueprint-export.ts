// Story 16.8: a project's blueprint, revisions and proposals as text for a downloaded file (data-export.ts). It only reads.
// The stored JSON is passed on as it is stored, not parsed: that is what keeps a large project cheap.
import { EXPORT_BLUEPRINT_TABLES } from "./export-tables.ts";

type Row = Record<string, string | number | null>;
export type BlueprintList = "blueprint" | "revisions" | "proposals";

/** How many rows one file holds of a project, and how much text; the first row over it is still taken. */
const MOST: Record<BlueprintList, { rows: number; chars: number }> = {
  blueprint: { rows: 1, chars: Infinity },
  revisions: { rows: 200, chars: 4_000_000 },
  proposals: { rows: 200, chars: 2_000_000 },
};
const STORED_AS_JSON = new Set(["current_state", "ops_json", "actor_json", "reviewed_by", "accepted_op_ids_json"]);

/** A column's name in the file. */
export const fieldName = (column: string) => column.replace(/_json$/, "").replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());

export interface BlueprintPart {
  /** Fields of a JSON object, without its braces. */
  text: string;
  /** The organization this state was written for; null when nothing is stored or an old project does not say it. */
  orgId: string | null;
  exists: boolean;
  /** For each list with more rows: the `before` that gives them. */
  more: Partial<Record<BlueprintList, number>>;
  /** Values that are not readable as JSON and are null in the text. */
  unreadable: number;
}

export function blueprintPart(sql: SqlStorage, lists: readonly BlueprintList[], before: number | null): BlueprintPart {
  const meta = sql.exec<{ org_id: string | null }>("SELECT org_id FROM project_meta LIMIT 1").toArray()[0];
  const part: BlueprintPart = { text: "", orgId: meta?.org_id ?? null, exists: meta !== undefined, more: {}, unreadable: 0 };
  const fields: string[] = [];
  for (const list of lists) {
    const [table, { columns = [] }] = Object.entries(EXPORT_BLUEPRINT_TABLES).find(([, decided]) => decided.list === list)!;
    const key = list === "revisions" ? "revision" : "rowid";
    const most = MOST[list];
    const chosen = columns.map((c) => (STORED_AS_JSON.has(c) ? `CASE WHEN ${c} IS NULL OR json_valid(${c}) THEN ${c} ELSE '' END AS ${c}` : c)).join(", ");
    const rows: string[] = [];
    let chars = 0;
    let last = 0;
    for (const row of sql.exec<Row>(
      `SELECT ${key} AS "_at", ${chosen} FROM ${table} ${before === null ? "" : `WHERE ${key} < ?`} ORDER BY ${key} DESC LIMIT ${most.rows + 1}`,
      ...(before === null ? [] : [before]),
    )) {
      if (rows.length > 0 && (rows.length === most.rows || chars >= most.chars)) {
        if (list !== "blueprint") part.more[list] = last;
        break;
      }
      const values = columns.map((column) => {
        const value = row[column] ?? null;
        const json = STORED_AS_JSON.has(column) && value !== null;
        if (json && value === "") part.unreadable += 1;
        return `${JSON.stringify(fieldName(column))}: ${json ? value || "null" : JSON.stringify(value)}`;
      });
      const text = `{ ${values.join(", ")} }`;
      rows.push(text);
      chars += text.length;
      last = Number(row._at);
    }
    fields.push(`"${list}": ${list === "blueprint" ? (rows[0] ?? "null") : `[\n${rows.join(",\n")}\n]`}`);
  }
  part.text = fields.join(",\n");
  return part;
}

/** Answers GET /export-part inside BlueprintDO: the text as the body, the rest in one header. */
export function answerBlueprintPart(sql: SqlStorage, query: URLSearchParams): Response {
  const before = query.get("before");
  const { text, ...about } = blueprintPart(sql, (query.get("lists") ?? "").split(",") as BlueprintList[], before === null ? null : Number(before));
  return new Response(text, { headers: { "x-part": JSON.stringify(about) } });
}
