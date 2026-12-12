/**
 * Story 9.13 (J2): what each trigger step outputs, said once. The runtime's trigger executors produce these shapes
 * (packages/runtime test trigger-outputs.test.ts runs every one of them against this table), and the canvas's 'Data
 * from earlier steps' offers exactly these paths, so a field picked there is a field the run has.
 *
 * A trigger's output (its `out` port) is a few fixed fields plus the payload it started with: either spread at the top
 * (`payloadAt: ""`, so any payload field is a top-level field) or held whole under one field (`payloadAt: "record"`).
 */

export type TriggerFieldType = "string" | "number" | "boolean" | "object" | "array" | "any";

export interface TriggerOutputField {
  /** The path under the step's output: `{{steps.<id>.output.<path>}}`. */
  readonly path: string;
  readonly label: string;
  readonly dataType: TriggerFieldType;
}

export interface TriggerOutputShape {
  /** Fields the trigger always sets. */
  readonly fixed: readonly TriggerOutputField[];
  /** Where the payload goes: "" when its fields are spread at the top, else the field that holds it. */
  readonly payloadAt: string;
}

export const TRIGGER_OUTPUT_SHAPES: Readonly<Record<string, TriggerOutputShape>> = {
  "trigger.manual": { fixed: [], payloadAt: "" },
  "trigger.queue": { fixed: [], payloadAt: "" },
  "core.webhook": {
    fixed: [
      { path: "trigger", label: "trigger", dataType: "string" },
      { path: "method", label: "method", dataType: "string" },
      // The whole request body, whatever else it spreads at the top.
      { path: "body", label: "body", dataType: "object" },
    ],
    payloadAt: "",
  },
  "core.schedule": {
    fixed: [
      { path: "trigger", label: "trigger", dataType: "string" },
      { path: "intervalMinutes", label: "intervalMinutes", dataType: "number" },
      { path: "scheduledTime", label: "scheduledTime", dataType: "string" },
    ],
    payloadAt: "",
  },
  "core.brick_event": {
    fixed: [
      { path: "trigger", label: "trigger", dataType: "string" },
      { path: "event", label: "event", dataType: "string" },
    ],
    payloadAt: "",
  },
  "dynamic-entities.record_created": {
    fixed: [
      { path: "entity", label: "entity", dataType: "string" },
      { path: "record", label: "record", dataType: "object" },
    ],
    payloadAt: "record",
  },
  "webhook-gateway.inbound_webhook": {
    fixed: [
      { path: "verified", label: "verified", dataType: "boolean" },
      { path: "event", label: "event", dataType: "object" },
    ],
    payloadAt: "event",
  },
};

/** The output shape of a trigger step type, or undefined for a step that is not a known trigger. */
export function triggerOutputShape(type: string): TriggerOutputShape | undefined {
  return Object.hasOwn(TRIGGER_OUTPUT_SHAPES, type) ? TRIGGER_OUTPUT_SHAPES[type] : undefined;
}

/**
 * The fields a trigger's output has: its fixed fields, then each known payload field (a bound table's columns, say) at
 * the path the trigger puts it. Undefined for a step that is not a known trigger.
 */
export function triggerOutputFields(
  type: string,
  payloadFields: ReadonlyArray<{ name: string; dataType: TriggerFieldType }> = [],
): TriggerOutputField[] | undefined {
  const shape = triggerOutputShape(type);
  if (!shape) return undefined;
  const fields: TriggerOutputField[] = [...shape.fixed];
  const seen = new Set(fields.map((f) => f.path));
  for (const p of payloadFields) {
    const path = shape.payloadAt ? `${shape.payloadAt}.${p.name}` : p.name;
    if (seen.has(path)) continue;
    seen.add(path);
    fields.push({ path, label: p.name, dataType: p.dataType });
  }
  return fields;
}

/**
 * For a path a trigger's output does not have, the path the same field is at: a payload field written at the top of a
 * trigger that holds the payload under one field (`status` for Entity Record Created is `record.status`). Undefined
 * when there is nothing better to say (an unknown trigger, a payload spread at the top, or a path already under it).
 */
export function correctedTriggerPath(type: string, path: string): string | undefined {
  const shape = triggerOutputShape(type);
  if (!shape || !shape.payloadAt) return undefined;
  // A stale path through the output port (`out.status`, from canvases that offered port ids) names the same output.
  const segments = path.split(".");
  while (segments.length > 1 && TRIGGER_PORT_IDS.has(segments[0] ?? "")) segments.shift();
  const bare = segments.join(".");
  const root = segments[0] ?? "";
  if (!root) return undefined;
  if (shape.fixed.some((f) => f.path === root)) return bare === path ? undefined : bare;
  return `${shape.payloadAt}.${bare}`;
}

/** The ids a trigger's output port goes by in a path: `out` (the executor's port) and `output`. */
const TRIGGER_PORT_IDS = new Set(["out", "output"]);
