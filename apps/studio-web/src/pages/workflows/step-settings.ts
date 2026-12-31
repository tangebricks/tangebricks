import type { Icon } from "@phosphor-icons/react";
import { SEND_MESSAGE_SETTINGS } from "@tangebricks/sdk";
import { INSPECTOR_COPY, choiceWord, settingCopy } from "../../copy/inspector.ts";
import { ancestorAcceptedFields, validateStepExpression } from "../../types.ts";
import type { CatalogSettingDefinition, UpstreamAncestorNodeInfo, WorkflowNode } from "../../types.ts";
import type { UpstreamStep } from "../../ui/expression-field.tsx";

// Story 9.3 (EXPERIENCE.md Workflows, Inspector; component-specs 3, 11): the step inspector's Settings, worked out
// without React. A step's settings are its catalog config plus the few the legacy inspector added for the steps people
// map data into, plus any other key its data already has. Each becomes a field with a plain label: a choice (enum), a
// yes/no (boolean), or an expression field (text and numbers), which takes pills from earlier steps.
//
// Edits are a draft of overrides over the step's current values, so a change someone else makes to the step does not
// wipe them; the unsaved count is the overrides that differ from the current value. Save turns the draft into one
// update_node (and a bind_secret_ref when the secret changed), sent as one revision.

/** Settings the catalog does not declare but these steps read (moved from the legacy RightDock). */
const EXTRA_STEP_SETTINGS: Record<string, Record<string, CatalogSettingDefinition>> = {
  "core.if": {
    field: { type: "string", default: "" },
    value: { type: "string", default: "" },
  },
  "core.switch": {
    field: { type: "string", default: "type" },
    defaultBranch: { type: "string", default: "default" },
  },
  "core.format_template": {
    to: { type: "string", default: "" },
    subject: { type: "string", default: "" },
    template: { type: "string", default: "" },
  },
  // Story 9.13: the settings the brick lays over its input's message (@tangebricks/sdk sendMessageFromStep).
  "omnichannel-outbound.send_message": Object.fromEntries(
    Object.values(SEND_MESSAGE_SETTINGS).map((key) => [key, { type: "string", default: "" } satisfies CatalogSettingDefinition]),
  ),
  "core.http_request": {
    url: { type: "string", default: "" },
    body: { type: "string", default: "" },
  },
};

/** Data keys that are not settings: the bound table (its own field) and bookkeeping. */
const NOT_A_SETTING = /^(entity$|lastAuthor$|_|position$|pinned)/;

type SettingKind = "choice" | "toggle" | "expression";

export interface SettingField {
  key: string;
  kind: SettingKind;
  label: string;
  helper?: string;
  def: CatalogSettingDefinition;
  /** Choices, with their words. */
  options?: Array<{ value: string; label: string }>;
}

/** The step's settings, in order: the extra ones, the catalog's, then any other key the data holds. */
export function stepSettingFields(
  stepType: string,
  config: Record<string, CatalogSettingDefinition> | undefined,
  data: Record<string, unknown> | undefined,
): SettingField[] {
  const defs: Record<string, CatalogSettingDefinition> = { ...EXTRA_STEP_SETTINGS[stepType], ...config };
  for (const key of Object.keys(data ?? {})) {
    if (NOT_A_SETTING.test(key) || key in defs) continue;
    defs[key] = { type: "string", default: "" };
  }
  return Object.entries(defs).map(([key, def]) => {
    const copy = settingCopy(stepType, key);
    const base = { key, label: copy.label, ...(copy.helper ? { helper: copy.helper } : {}), def };
    if (def.type === "enum") return { ...base, kind: "choice", options: def.values.map((value) => ({ value, label: choiceWord(key, value) })) };
    if (def.type === "boolean") return { ...base, kind: "toggle" };
    return { ...base, kind: "expression" };
  });
}

/** A setting's value as the step holds it now (its default when unset). */
export function currentSettingValue(field: SettingField, data: Record<string, unknown> | undefined): unknown {
  return data && field.key in data ? data[field.key] : field.def.default;
}

/** A value as the expression field shows it. */
export function asText(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** What an edited value is stored as: numbers stay numbers when they are plain numbers (no expression). */
export function storedValue(def: CatalogSettingDefinition, value: unknown): unknown {
  if ((def.type === "integer" || def.type === "number") && typeof value === "string" && !value.includes("{{")) {
    const trimmed = value.trim();
    if (trimmed !== "" && Number.isFinite(Number(trimmed))) return Number(trimmed);
  }
  return value;
}

/** Why a setting's value can't be saved, in a sentence, or nothing. Expressions are checked against earlier steps. */
export function settingError(def: CatalogSettingDefinition, value: unknown, ancestorFields: Record<string, string[]>): string | undefined {
  const text = asText(value);
  if (text.includes("{{") || text.includes("}}")) {
    const check = validateStepExpression(text, ancestorFields);
    return check.ok ? undefined : (check.reason ?? INSPECTOR_COPY.errors.required);
  }
  const e = INSPECTOR_COPY.errors;
  switch (def.type) {
    case "integer": {
      if (text.trim() === "") return e.required;
      const n = Number(text);
      if (!Number.isInteger(n) || n < def.min || n > def.max) return e.wholeNumber(def.min, def.max);
      return undefined;
    }
    case "number": {
      if (text.trim() === "") return e.required;
      const n = Number(text);
      if (!Number.isFinite(n)) return e.number;
      if (def.min !== undefined && n < def.min) return e.atLeast(def.min);
      if (def.max !== undefined && n > def.max) return e.atMost(def.max);
      return undefined;
    }
    case "enum":
      return def.values.includes(text) ? undefined : e.choice;
    case "boolean":
      return typeof value === "boolean" ? undefined : e.choice;
    case "string":
      if (def.minLength !== undefined && text.length < def.minLength) return e.tooShort(def.minLength);
      if (def.maxLength !== undefined && text.length > def.maxLength) return e.tooLong(def.maxLength);
      return undefined;
  }
}

/** The earlier steps' fields, as the expression field's picker tree (paths without the braces). */
export function upstreamSteps(ancestors: UpstreamAncestorNodeInfo[], iconFor: (node: WorkflowNode) => Icon | undefined): UpstreamStep[] {
  return ancestors.map((anc) => {
    const icon = iconFor(anc.node);
    return {
      id: anc.node.id,
      label: anc.label,
      ...(icon ? { icon } : {}),
      fields: anc.fields.map((f) => ({ path: f.expression.replace(/^\{\{\s*|\s*\}\}$/g, ""), label: f.label })),
    };
  });
}

/** The fields each earlier step outputs, for checking expressions. */
export function ancestorFieldMap(ancestors: UpstreamAncestorNodeInfo[]): Record<string, string[]> {
  // Offered fields, hidden ones still accepted (a trigger's port id) and "*" for a payload spread at the top.
  return Object.fromEntries(ancestors.map((anc) => [anc.node.id, ancestorAcceptedFields(anc)]));
}

/** The step's pending edits: overrides over its current values. `null` for the table removes it. */
export interface StepDraft {
  nodeId: string;
  workflowId: string;
  /** The revision the first edit was made on; Save sends it, so an overlapping change made since is a conflict. */
  baseRevision: number;
  label?: string;
  data: Record<string, unknown>;
  /** The secret to bind (a saved handle), or a new value to seal under the step's handle. */
  secret?: { kind: "saved"; handle: string } | { kind: "new"; value: string };
}

export function emptyDraft(node: WorkflowNode, workflowId: string, revision: number): StepDraft {
  return { nodeId: node.id, workflowId, baseRevision: revision, data: {} };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The draft's edits that differ from the step as it is now: setting keys, plus "__label__" and "__secret__". */
export function changedKeys(draft: StepDraft, node: WorkflowNode, defs: Record<string, CatalogSettingDefinition>, boundSecret: string): string[] {
  const keys: string[] = [];
  if (draft.label !== undefined && draft.label.trim() !== (node.label ?? node.id)) keys.push("__label__");
  for (const [key, value] of Object.entries(draft.data)) {
    const def = defs[key];
    const now = node.data?.[key] ?? (def ? def.default : undefined);
    const next = def ? storedValue(def, value) : value;
    if (key === "entity" ? (value ?? "") !== (node.data?.entity ?? "") : !same(next, now)) keys.push(key);
  }
  // Choosing "saved" without picking one is not a change (there is no unbind here); a new value counts once typed.
  if (draft.secret && (draft.secret.kind === "new" ? draft.secret.value.trim() !== "" : draft.secret.handle !== "" && draft.secret.handle !== boundSecret))
    keys.push("__secret__");
  return keys;
}

/** The step's data after the draft: current data with the edits on top (stored types), the table removed when cleared. */
export function mergedData(draft: StepDraft, node: WorkflowNode, defs: Record<string, CatalogSettingDefinition>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...node.data };
  for (const [key, value] of Object.entries(draft.data)) {
    if (key === "entity" && (value === null || value === "")) {
      delete next.entity;
      continue;
    }
    const def = defs[key];
    next[key] = def ? storedValue(def, value) : value;
  }
  return next;
}

/** The name the step will have after Save. */
export function draftName(draft: StepDraft | null, node: WorkflowNode): string {
  const label = draft?.label?.trim();
  return label || node.label || node.id;
}

/** The secret name a step's secret is bound under (as the legacy inspector did): a webhook's signing secret, else a bearer key. */
export function stepSecretName(stepType: string): string {
  return stepType === "core.webhook" ? "WEBHOOK_SIGNING_SECRET" : "AUTHORIZATION_BEARER";
}

/**
 * The handle a new secret value for this step is sealed under: scoped by workflow (step ids are unique only within a
 * workflow) and never one already in use, so a Save can't overwrite another step's secret. Typing a new value for a step
 * that already has one seals it under a fresh handle too and rebinds it in the same commit: the old secret keeps working
 * until that commit lands.
 */
export function stepSecretHandle(workflowId: string, nodeId: string, taken: readonly string[]): string {
  const slug = (s: string) =>
    s
      .replace(/[^a-z0-9]+/gi, "_")
      .replace(/^_+|_+$/g, "")
      .toLowerCase();
  // 4 + 50 + "_key" + up to 6 digits stays within a handle's 64 characters.
  const stem = `sec_${slug(workflowId)}_${slug(nodeId)}`.slice(0, 54);
  let handle = `${stem}_key`;
  for (let n = 2; taken.includes(handle); n++) handle = `${stem}_key${n}`;
  return handle;
}

/** Whether a step can carry a secret: a webhook trigger, an HTTP request, an app or a brick action (core logic and data cannot). */
export function stepTakesSecret(stepType: string): boolean {
  if (stepType === "core.webhook" || stepType === "core.http_request") return true;
  return !stepType.startsWith("core.");
}

/** The ops Save sends, as one revision: the step's update, and the secret's binding when it changed. */
export function saveOps(
  draft: StepDraft,
  node: WorkflowNode,
  defs: Record<string, CatalogSettingDefinition>,
  boundSecret: string,
  stamp: number,
  /** The handle a typed secret value was sealed under (stepSecretHandle), when the draft holds one. */
  sealedHandle = "",
  /** Another workflow has a step of this id (isSharedStepId): a key bound to the id is not used, so the settings name it. */
  sharedId = false,
): Array<Record<string, unknown>> {
  const ops: Array<Record<string, unknown>> = [
    {
      opId: `update-node-${node.id}-${stamp}`,
      type: "update_node",
      workflowId: draft.workflowId,
      nodeId: node.id,
      label: draftName(draft, node),
      data: mergedData(draft, node, defs),
    },
  ];
  const secret = draft.secret;
  const ref = secret?.kind === "saved" ? secret.handle : secret?.kind === "new" && secret.value.trim() ? sealedHandle : "";
  if (ref && ref !== boundSecret) {
    // Story 14.33: a connection the step's settings name wins over a bound key, so the picked key takes its place there. Not
    // the place of a workspace's own connection: each workspace would send through the one key.
    const [update] = ops as [{ data: Record<string, unknown> }];
    const named = (update.data.connectionRef || update.data.connection) as { scope?: unknown } | string | null | undefined;
    const workspaces = typeof named === "object" && named?.scope === "workspace";
    const typed = "connectionRef" in draft.data || "connection" in draft.data;
    if (node.type.startsWith("int:") && (named || sharedId) && !workspaces && !typed) {
      update.data = { ...update.data, connectionRef: ref };
      // The binding of a shared id would be the other step's too, once this one is gone.
      if (sharedId) return ops;
    }
    ops.push({
      opId: `bind-node-sec-${node.id}-${stamp}`,
      type: "bind_secret_ref",
      targetKind: "connection",
      targetId: node.id,
      secretName: stepSecretName(node.type),
      // Two workflows have a step of this id: the key is for this one.
      ...(sharedId ? { workflowId: draft.workflowId } : {}),
      ref,
    });
  }
  return ops;
}

/** A value as one line of text for the conflict card and the compare rows. */
export function displayValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** The conflict card's rows: each field whose two versions differ, with its plain label. */
export function conflictRows(
  stepType: string,
  mine: { data: Record<string, unknown>; label?: string },
  latest: { data: Record<string, unknown>; label?: string },
): Array<{ label: string; mine?: string; latest?: string }> {
  const rows: Array<{ label: string; mine?: string; latest?: string }> = [];
  if (mine.label !== undefined && mine.label !== latest.label) {
    rows.push({ label: INSPECTOR_COPY.conflict.nameRow, mine: mine.label, latest: latest.label ?? undefined });
  }
  const keys = [...new Set([...Object.keys(mine.data), ...Object.keys(latest.data)])].filter((k) => !NOT_A_SETTING.test(k) || k === "entity");
  for (const key of keys.sort()) {
    if (same(mine.data[key], latest.data[key])) continue;
    const label = key === "entity" ? INSPECTOR_COPY.table : settingCopy(stepType, key).label;
    rows.push({ label, mine: displayValue(mine.data[key]), latest: displayValue(latest.data[key]) });
  }
  return rows;
}

/** A new setting's name is a plain identifier the step does not have yet. */
export function validNewSettingKey(key: string, existing: readonly string[]): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !NOT_A_SETTING.test(key) && !existing.includes(key);
}
