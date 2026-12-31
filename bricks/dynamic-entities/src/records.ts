import { z } from "zod";
import { MONEY_CURRENCY_SUFFIX, fieldColumns, tableName } from "@tangebricks/sdk";
import type { D1Like, Entity, EntityField } from "@tangebricks/sdk";

// The records of one declared entity: what a value may be, and how a record is checked, stored and read. The routes and
// the create_record workflow step both use this, so a record made by a workflow is checked and stored as one made over
// HTTP. The rules of routes.ts hold here too: the caller passes the verified workspace, only checked identifiers are
// placed in SQL text, and every value is a bound parameter.

export type Row = Record<string, unknown>;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const q = (identifier: string) => `"${identifier}"`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written YYYY-MM-DD (so not 2026-13-01 or 2026-02-30). */
function isCalendarDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  // setUTCFullYear, not Date.UTC: Date.UTC reads years 0-99 as 1900-1999, and the table's date() accepts them as written.
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function valueSchema(field: EntityField): z.ZodType {
  switch (field.type) {
    case "text":
    case "longtext":
      return z.string().max(field.maxLength);
    case "number": {
      let schema = z.number().int().refine(Number.isSafeInteger, "must be a whole number");
      if (field.min !== undefined) schema = schema.min(field.min);
      if (field.max !== undefined) schema = schema.max(field.max);
      return schema;
    }
    case "boolean":
      return z.boolean();
    case "enum":
      return z.enum(field.values as [string, ...string[]]);
    case "relation":
      return z.string().regex(UUID, `must be the id of a ${field.relation}`);
    case "date":
      return z.string().refine(isCalendarDate, "must be a date written YYYY-MM-DD");
    case "money":
      return z.strictObject({
        amount: z.number().int("must be a whole number of minor units (1999 for 19.99)").refine(Number.isSafeInteger, "must be a whole number"),
        currency: z.enum(field.currencies as [string, ...string[]]),
      });
  }
}

export function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
}

/** What the database holds for a field becomes what a client sees: booleans are stored as 0 and 1, money as two columns. */
export function present(entity: Entity, row: Row): Row {
  const out: Row = { id: row.id };
  for (const field of entity.fields) {
    const value = row[field.name] ?? null;
    if (field.type === "boolean") out[field.name] = value === null ? null : Boolean(value);
    else if (field.type === "money") out[field.name] = value === null ? null : { amount: value, currency: row[field.name + MONEY_CURRENCY_SUFFIX] ?? null };
    else out[field.name] = value;
  }
  out.created_at = row.created_at;
  out.updated_at = row.updated_at;
  return out;
}

/** What a client sends becomes what is stored: one value per column of the field (see fieldColumns). */
export function store(field: EntityField, value: unknown): unknown[] {
  const missing = value === undefined || value === null;
  if (field.type === "money") {
    const money = value as { amount: number; currency: string } | null | undefined;
    return missing ? [null, null] : [money!.amount, money!.currency];
  }
  return [missing ? null : field.type === "boolean" ? (value ? 1 : 0) : value];
}

export type CreateRecordResult = { ok: true; item: Row } | { ok: false; message: string };

export function entityRecords(entity: Entity) {
  const table = q(tableName(entity));
  const columns = entity.fields.flatMap((f) => fieldColumns(f).map(q));
  const relations = entity.fields.filter((f): f is Extract<EntityField, { type: "relation" }> => f.type === "relation");
  const selectList = [q("id"), ...columns, q("created_at"), q("updated_at")].join(", ");

  // Create and update accept only declared fields; anything else in the body (a workspace_id, an id, a made-up column)
  // is dropped by the schema before it can reach SQL.
  const shape: Record<string, z.ZodType> = {};
  const updateShape: Record<string, z.ZodType> = {};
  for (const field of entity.fields) {
    const value = valueSchema(field);
    shape[field.name] = field.required ? value : value.nullable().optional();
    updateShape[field.name] = (field.required ? value : value.nullable()).optional();
  }
  const createSchema = z.object(shape);
  const updateSchema = z.object(updateShape);

  const readOne = (db: D1Like, workspaceId: string, id: string) =>
    db.prepare(`SELECT ${selectList} FROM ${table} WHERE "id" = ? AND "workspace_id" = ?`).bind(id, workspaceId).first<Row>();

  // A related id must be a row of the target entity in this workspace. A row of another workspace, of another entity,
  // or none at all gets the same answer. The id already matched the UUID pattern in the schema.
  const missingRelations = async (db: D1Like, workspaceId: string, data: Row): Promise<string | null> => {
    const problems: string[] = [];
    for (const field of relations) {
      const value = data[field.name];
      if (typeof value !== "string") continue;
      const found = await db
        .prepare(`SELECT 1 AS found FROM ${q(tableName({ name: field.relation }))} WHERE "id" = ? AND "workspace_id" = ?`)
        .bind(value, workspaceId)
        .first<{ found: number }>();
      if (!found) problems.push(`${field.name}: no ${field.relation} with this id in this workspace`);
    }
    return problems.length > 0 ? problems.join("; ") : null;
  };

  /**
   * Checks `input` and stores it as a record of the workspace; a refusal writes nothing. With `onceId` (a UUID made from
   * the caller's idempotency key and the workspace) a second call finds the record of the first and answers that.
   */
  const create = async (db: D1Like, workspaceId: string, input: unknown, onceId?: string): Promise<CreateRecordResult> => {
    if (onceId !== undefined) {
      const earlier = await readOne(db, workspaceId, onceId);
      if (earlier) return { ok: true, item: present(entity, earlier) };
    }
    const body = createSchema.safeParse(input);
    if (!body.success) return { ok: false, message: describeIssues(body.error) };
    const data = body.data as Row;
    const missing = await missingRelations(db, workspaceId, data);
    if (missing) return { ok: false, message: missing };
    const id = onceId ?? crypto.randomUUID();
    // Two attempts at the same time: the second insert does nothing, and both read the one row.
    await db
      .prepare(
        `INSERT INTO ${table} ("id", "workspace_id", ${columns.join(", ")}) VALUES (?, ?, ${columns.map(() => "?").join(", ")})${onceId !== undefined ? ' ON CONFLICT("id") DO NOTHING' : ""}`,
      )
      .bind(id, workspaceId, ...entity.fields.flatMap((f) => store(f, data[f.name])))
      .run();
    return { ok: true, item: present(entity, (await readOne(db, workspaceId, id))!) };
  };

  return { table, selectList, updateSchema, readOne, missingRelations, create };
}
