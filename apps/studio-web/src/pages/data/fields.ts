import { ENTITY_NAME_PATTERN, ENTITY_RELATION_PATTERN, ENUM_VALUE_PATTERN } from "@tangebricks/blueprint";
import { RESERVED_FIELD_NAMES } from "@tangebricks/sdk";
import { FIELDS_COPY } from "../../copy/data.ts";
import type { Permission } from "../../data/permissions.ts";
import type { StudioView } from "../../navigation.ts";
import { canvasLockReason } from "../../store.ts";
import type { CanvasLock } from "../../store.ts";
import type { EntityDefinition, EntityField, EntityFieldType, WorkflowDefinition } from "../../types.ts";

// Story 10.9 (EXPERIENCE.md Data, Fields; AD-13; R9): what the Fields tab knows without React. The 12 field types, a
// field's details in words, a draft field's problems in the copy's sentences, what a change destroys and which
// workflows it reaches, the one lock rule, and the ops each save commits (one batch, one revision, one undo).

/** The blueprint's 12 field types, in the order the Type select lists them. */
export const FIELD_TYPES: readonly EntityFieldType[] = [
  "text",
  "string",
  "number",
  "integer",
  "boolean",
  "enum",
  "json",
  "datetime",
  "relation",
  "date",
  "money",
  "longtext",
];

/** A table holds at most this many fields (the blueprint's EntitySchema). */
export const MAX_FIELDS = 30;

/** Why the fields can't be changed here, or null when they can. One rule for every edit action and every send. */
export function fieldsLockReason({
  environment,
  edit,
  canvas,
}: {
  environment: StudioView["environment"];
  edit: Permission;
  canvas: CanvasLock | null;
}): string | null {
  if (!edit.allowed) return edit.reason ?? FIELDS_COPY.lock.readOnly;
  if (environment === "production") return FIELDS_COPY.lock.production;
  if (canvas) return canvasLockReason(canvas);
  return null;
}

/** A field's settings beyond its type, in words ("Up to 160 characters · Unique"); empty when it has none. */
export function fieldDetails(field: EntityField): string {
  const parts: string[] = [];
  const d = FIELDS_COPY.details;
  if (field.type === "number" || field.type === "integer") {
    if (field.min !== undefined && field.max !== undefined) parts.push(d.range(field.min, field.max));
    else if (field.min !== undefined) parts.push(d.atLeast(field.min));
    else if (field.max !== undefined) parts.push(d.atMost(field.max));
  } else if (field.type === "enum") {
    parts.push(d.oneOf(field.values));
  } else if (field.type === "money") {
    parts.push(d.currencies(field.currencies));
  } else if ("maxLength" in field && field.maxLength !== undefined) {
    parts.push(d.upTo(field.maxLength));
  }
  if (field.relation) parts.push(d.linksTo(field.relation));
  if (field.unique) parts.push(d.unique);
  if (field.indexed) parts.push(d.indexed);
  if (field.default !== undefined && String(field.default) !== "") parts.push(d.defaultsTo(String(field.default)));
  return parts.join(" · ");
}

/**
 * The field with another type: the name, required, unique, indexed and default carried over, the new type's own
 * settings at their defaults (or kept from before when the type had them).
 */
export function fieldWithType(field: EntityField, type: EntityFieldType, tables: readonly string[] = []): EntityField {
  if (field.type === type) return field;
  const base = {
    name: field.name,
    required: field.required ?? false,
    ...(field.unique ? { unique: true } : {}),
    ...(field.indexed ? { indexed: true } : {}),
  };
  switch (type) {
    case "enum":
      return { ...base, type, values: ["draft", "active"] };
    case "money":
      return { ...base, type, currencies: ["INR"] };
    case "number":
    case "integer":
    case "boolean":
    case "date":
      return { ...base, type };
    case "longtext":
      return { ...base, type, maxLength: 20000 };
    case "relation":
      return { ...base, type, relation: tables[0] ? `${tables[0]}.id` : "", maxLength: 64 };
    case "json":
      return { ...base, type, maxLength: 5000 };
    case "datetime":
      return { ...base, type, maxLength: 64 };
    default:
      return { ...base, type, maxLength: 500 };
  }
}

/** A new field: the next free `field_<n>` name, text, optional. */
export function blankField(fields: readonly EntityField[]): EntityField {
  const names = new Set(fields.map((f) => f.name));
  let n = fields.length + 1;
  while (names.has(`field_${n}`)) n += 1;
  return { name: `field_${n}`, type: "text", required: false, maxLength: 500 };
}

/** The field as it is saved: the name trimmed, a relation only on a relation field, list values trimmed. */
export function normalizeField(field: EntityField): EntityField {
  const name = field.name.trim();
  if (field.type === "enum") return { ...field, name, values: field.values.map((v) => v.trim()).filter(Boolean) };
  if (field.type === "money") return { ...field, name, currencies: field.currencies.map((c) => c.trim()).filter(Boolean) };
  if (field.type === "relation") return { ...field, name, relation: (field.relation ?? "").trim() };
  const { relation: _relation, ...rest } = field;
  return { ...rest, name } as EntityField;
}

/** A list typed as "a, b, c". */
export function splitList(text: string): string[] {
  return text
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/** What is wrong with a draft field, in the copy's words, by the part to fix; empty when it can be saved. */
export function fieldProblems(field: EntityField, others: readonly EntityField[]): { name?: string; values?: string; currencies?: string; relation?: string } {
  const p = FIELDS_COPY.problems;
  const problems: { name?: string; values?: string; currencies?: string; relation?: string } = {};
  const name = field.name.trim();
  if (!name) problems.name = p.nameEmpty;
  else if (RESERVED_FIELD_NAMES.has(name)) problems.name = p.nameReserved(name);
  else if (!ENTITY_NAME_PATTERN.test(name)) problems.name = p.namePattern;
  else if (others.some((f) => f.name === name)) problems.name = p.nameTaken(name);
  if (field.type === "enum") {
    const values = field.values;
    if (values.length === 0) problems.values = p.valuesEmpty;
    else if (values.length > 20) problems.values = p.valuesTooMany;
    else if (values.some((v) => !ENUM_VALUE_PATTERN.test(v))) problems.values = p.valuesPattern;
    else if (new Set(values).size !== values.length) problems.values = p.valuesRepeated;
  }
  if (field.type === "money") {
    const codes = field.currencies;
    if (codes.length === 0) problems.currencies = p.currenciesEmpty;
    else if (codes.length > 20) problems.currencies = p.currenciesTooMany;
    else if (codes.some((c) => !/^[A-Z]{3}$/.test(c))) problems.currencies = p.currenciesPattern;
    else if (new Set(codes).size !== codes.length) problems.currencies = p.currenciesRepeated;
  }
  if (field.type === "relation" && !ENTITY_RELATION_PATTERN.test((field.relation ?? "").trim())) problems.relation = p.relationEmpty;
  return problems;
}

/** What is wrong with a new table's name, or undefined. `reserved` are the route prefixes the bricks serve. */
export function tableNameProblem(name: string, tables: readonly string[], reserved: ReadonlySet<string>): string | undefined {
  const p = FIELDS_COPY.problems;
  const trimmed = name.trim();
  if (!trimmed) return p.tableEmpty;
  if (!ENTITY_NAME_PATTERN.test(trimmed)) return p.tablePattern;
  if (reserved.has(trimmed)) return p.tableReserved(trimmed);
  if (tables.includes(trimmed)) return p.tableTaken(trimmed);
  return undefined;
}

/**
 * The column a type is stored in, as the deploy maps it (packages/blueprint toSdkEntity, packages/sdk columnSql): text,
 * string, json, datetime and longtext are all a TEXT column, number and integer an INTEGER one. A change between two
 * types of the same storage keeps the column and its values.
 */
function storageOf(type: EntityFieldType): string {
  if (type === "text" || type === "string" || type === "json" || type === "datetime" || type === "longtext") return "text";
  if (type === "number" || type === "integer") return "integer";
  return type;
}

/** How a saved field changes into the draft: a rename, or a new type stored differently, drops the stored values. */
export function fieldChange(before: EntityField, after: EntityField): "rename" | "retype" | null {
  if (before.name !== after.name.trim()) return "rename";
  if (storageOf(before.type) !== storageOf(after.type)) return "retype";
  return null;
}

/**
 * What a change that keeps the values may make them break, in the copy's words (a warning, not a confirm): a value no
 * longer allowed, required on a field records may have left empty, a shorter limit, a new type of the same storage.
 */
export function fieldRisks(before: EntityField, after: EntityField): string[] {
  const r = FIELDS_COPY.risks;
  const risks: string[] = [];
  if (fieldChange(before, after)) return risks;
  if (before.type !== after.type) risks.push(r.retyped(before.type, after.type));
  if (before.type === "enum" && after.type === "enum") {
    const gone = before.values.filter((v) => !after.values.includes(v));
    if (gone.length > 0) risks.push(r.valuesRemoved(gone));
  }
  if (before.type === "money" && after.type === "money") {
    const gone = before.currencies.filter((c) => !after.currencies.includes(c));
    if (gone.length > 0) risks.push(r.currenciesRemoved(gone));
  }
  if (!before.required && after.required) risks.push(r.nowRequired);
  const beforeMax = "maxLength" in before ? before.maxLength : undefined;
  const afterMax = "maxLength" in after ? after.maxLength : undefined;
  if (beforeMax !== undefined && afterMax !== undefined && afterMax < beforeMax) risks.push(r.shorter(afterMax));
  return risks;
}

/** The other tables with a relation field linking to `table`, which its removal would leave pointing nowhere. */
export function tablesLinkingTo(entities: readonly EntityDefinition[], table: string): string[] {
  return entities
    .filter((e) => e.name !== table && e.fields.some((f) => f.type === "relation" && (f.relation === table || (f.relation ?? "").startsWith(`${table}.`))))
    .map((e) => e.name);
}

/** The workflows a change reaches: a step's data or a `col-*` port that names the table, and the field when given. */
export function affectedWorkflows(workflows: readonly WorkflowDefinition[], table: string, field?: string): Array<{ id: string; name: string }> {
  const out: Array<{ id: string; name: string }> = [];
  // The table as a whole string, or as `<table>.` after a non-name character (so `pro_invoices.amount` is not invoices).
  const tableRef = new RegExp(`(^|[^a-z0-9_])${table}\\.`);
  const namesTable = (data: string) => data.includes(`"${table}"`) || tableRef.test(data);
  for (const wf of workflows) {
    const steps = wf.nodes.map((node) => ({ node, data: JSON.stringify(node.data ?? {}) }));
    const touchesTable = steps.some(({ node, data }) => node.data?.entity === table || namesTable(data));
    if (!touchesTable) continue;
    if (field !== undefined) {
      const fieldRef = new RegExp(`(^|[^a-z0-9_])${field}([^a-z0-9_]|$)`);
      const touchesField =
        steps.some(({ data }) => fieldRef.test(data)) || wf.edges.some((e) => e.sourceHandle === `col-${field}` || e.targetHandle === `col-${field}`);
      if (!touchesField) continue;
    }
    out.push({ id: wf.id, name: wf.name });
  }
  return out;
}

type Op = Record<string, unknown>;

/** The table with new fields, as one `update_entity` op. */
export function updateFieldsOp(entity: EntityDefinition, fields: EntityField[], stamp = Date.now()): Op {
  return { opId: `update-entity-${entity.name}-${stamp}`, type: "update_entity", entity: { ...entity, fields } };
}

/** The fields with the one at `index` moved by `by` (-1 up, 1 down); the same list when it can't move. */
export function moveField(fields: readonly EntityField[], index: number, by: -1 | 1): EntityField[] {
  const target = index + by;
  const next = [...fields];
  if (index < 0 || index >= next.length || target < 0 || target >= next.length) return next;
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}
