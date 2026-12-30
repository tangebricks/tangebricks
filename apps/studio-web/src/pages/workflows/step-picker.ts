import { STEP_PICKER_COPY } from "../../copy/workflows.ts";
import type { PaletteNodeItem, WorkflowDefinition, WorkflowNode } from "../../types.ts";

// Story 9.6 (R3; EXPERIENCE.md Workflows; component-specs 18): what the step picker lists and what picking a step
// sends. The groups are Logic, Data, Your bricks and Apps (HTTP is an app step); triggers are not steps to add, they
// come from 'Choose a trigger' (story 9.5). Picking sends one change: the new step, the edge from the output the '+'
// sits under (so a branch keeps its label), and the step's place on the canvas below that output.

export type StepPickerGroupId = "logic" | "data" | "bricks" | "apps";

const STEP_PICKER_GROUP_ORDER: readonly StepPickerGroupId[] = ["logic", "data", "bricks", "apps"];

/** The picker group a step belongs to; null for a trigger (it is never added after an output). */
export function stepPickerGroupOf(item: PaletteNodeItem): StepPickerGroupId | null {
  if (item.role === "trigger" || item.category === "triggers") return null;
  switch (item.category) {
    case "logic":
      return "logic";
    case "data":
      return "data";
    case "brick-actions":
      return "bricks";
    case "integrations":
    case "http":
      return "apps";
    default:
      return null;
  }
}

function matches(item: PaletteNodeItem, query: string): boolean {
  if (!query) return true;
  const haystack = [item.label, item.summary, item.type, item.brickId, item.brickDisplayName, item.app].filter(Boolean).join(" ").toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}

export interface StepPickerGroupItems {
  id: StepPickerGroupId;
  heading: string;
  items: PaletteNodeItem[];
}

/**
 * The picker's groups for a search, in order, each without the steps the search leaves out (a group may be empty).
 * In Your bricks the steps of bricks that are on come first.
 */
export function stepPickerGroups(items: readonly PaletteNodeItem[], query: string): StepPickerGroupItems[] {
  const q = query.trim();
  return STEP_PICKER_GROUP_ORDER.map((id) => {
    const inGroup = items.filter((item) => stepPickerGroupOf(item) === id && matches(item, q));
    const sorted = id === "bricks" ? [...inGroup.filter((i) => i.isBrickEnabled), ...inGroup.filter((i) => !i.isBrickEnabled)] : inGroup;
    return { id, heading: STEP_PICKER_COPY.groups[id], items: sorted };
  });
}

/** The first step a search shows that can be added (not an off brick's), else the first step it shows. */
export function firstPickable(groups: readonly StepPickerGroupItems[]): PaletteNodeItem | null {
  const all = groups.flatMap((g) => g.items);
  return all.find((item) => item.isBrickEnabled) ?? all[0] ?? null;
}

/**
 * The step ids a new step can't take: those of every workflow, and those a key is still bound to. A key is bound by the
 * step's id alone, so a second step of that id would get the first one's key (story 14.33).
 */
export function takenStepIds(
  state: { workflows?: ReadonlyArray<Pick<WorkflowDefinition, "nodes">>; secretRefs?: ReadonlyArray<{ targetId: string }> } | null,
): string[] {
  return [...(state?.workflows ?? []).flatMap((wf) => wf.nodes.map((n) => n.id)), ...(state?.secretRefs ?? []).map((s) => s.targetId)];
}

/** A step id nothing has: `node-<type>-<n>`, n from the step count (`node-if-2`, `node-math-3`). */
export function newStepId(workflow: Pick<WorkflowDefinition, "nodes">, type: string, others: readonly string[] = []): string {
  const slug = type
    .replace(/^core\./, "")
    .replace(/[^a-z0-9]+/gi, "-")
    .toLowerCase();
  const taken = new Set([...workflow.nodes.map((n) => n.id), ...others]);
  let n = workflow.nodes.length + 1;
  while (taken.has(`node-${slug}-${n}`)) n += 1;
  return `node-${slug}-${n}`;
}

/** Card spacing on the canvas: a step card is 240 wide; outputs fan out sideways, the next step sits a row below. */
const COLUMN = 280;
const ROW = 200;

/**
 * Where a step added after output `portIndex` of `portCount` goes: a row below its source, under that output, moved
 * sideways (in columns) until no other step is within a card of it.
 */
export function newStepPosition(
  source: { x: number; y: number },
  portIndex: number,
  portCount: number,
  taken: ReadonlyArray<{ x: number; y: number }>,
): { x: number; y: number } {
  const y = source.y + ROW;
  const base = source.x + Math.round((portIndex - (portCount - 1) / 2) * COLUMN);
  const free = (x: number) => !taken.some((p) => Math.abs(p.x - x) < COLUMN - 20 && Math.abs(p.y - y) < ROW - 20);
  for (let step = 0; step < 50; step += 1) {
    const offsets = step === 0 ? [0] : [step * COLUMN, -step * COLUMN];
    for (const offset of offsets) if (free(base + offset)) return { x: base + offset, y };
  }
  return { x: base, y };
}

/**
 * The ops of one pick, one revision: the step, the edge from the output, the step's place (only its own: the layout
 * merges, so other steps' places, an agent's included, stay as the server has them), and, for an app step with a key
 * already saved, that key's binding.
 */
export function addStepOps(input: {
  workflow: Pick<WorkflowDefinition, "id" | "nodes" | "edges">;
  item: Pick<PaletteNodeItem, "type" | "label" | "defaultData">;
  from: { stepId: string; portId: string };
  /** The new step's input port (the first one its definition has). */
  targetPort: string;
  position: { x: number; y: number };
  /** A saved key to bind to the new step (bind_secret_ref, as the Inspector's Save does). */
  bind?: { ref: string; secretName: string };
  /** Ids the new step can't take besides the workflow's own (takenStepIds). */
  taken?: readonly string[];
  stamp: number;
}): { stepId: string; ops: Array<Record<string, unknown>> } {
  const { workflow, item, from, targetPort, position, bind, stamp } = input;
  const stepId = newStepId(workflow, item.type, input.taken);
  const node: WorkflowNode = { id: stepId, type: item.type, label: item.label, data: structuredClone(item.defaultData) };
  const baseEdgeId = `e-${from.stepId}-${from.portId}-${stepId}-${targetPort}`;
  let edgeId = baseEdgeId;
  let suffix = 2;
  while (workflow.edges.some((e) => e.id === edgeId)) {
    edgeId = `${baseEdgeId}-${suffix}`;
    suffix += 1;
  }
  const ops: Array<Record<string, unknown>> = [
    { opId: `add-node-${stepId}-${stamp}`, type: "add_node", workflowId: workflow.id, node },
    {
      opId: `connect-${edgeId}-${stamp}`,
      type: "connect_edges",
      workflowId: workflow.id,
      edges: [{ id: edgeId, source: from.stepId, sourceHandle: from.portId, target: stepId, targetHandle: targetPort }],
    },
    { opId: `set-layout-${stepId}-${stamp}`, type: "set_metadata", metadata: { layout: { [stepId]: position } } },
  ];
  if (bind) ops.push(bindStepKeyOp(stepId, bind, stamp));
  return { stepId, ops };
}

/** Binds a key to a step under its secret name, as the Inspector's Save does (targetKind "connection", the step's id). */
export function bindStepKeyOp(stepId: string, bind: { ref: string; secretName: string }, stamp: number): Record<string, unknown> {
  return {
    opId: `bind-secret-${stepId}-${stamp}`,
    type: "bind_secret_ref",
    targetKind: "connection",
    targetId: stepId,
    secretName: bind.secretName,
    ref: bind.ref,
  };
}

/**
 * A key already saved for an app (a vault secret for the app, or a `sec_<app>` handle the project declares): the new
 * step uses it instead of asking again. Null when there is none.
 */
export function appSavedKey(
  app: string,
  secrets: ReadonlyArray<{ ref: string; appOrBrick?: string }>,
  secretRefs: ReadonlyArray<{ ref: string }>,
): string | null {
  const own = (ref: string) => ref === `sec_${app}` || ref.startsWith(`sec_${app}_`);
  return secrets.find((s) => s.appOrBrick === app || own(s.ref))?.ref ?? secretRefs.find((s) => own(s.ref))?.ref ?? null;
}

/** The app an app step talks to (`int:slack.post_message` is slack); null for any other step (HTTP needs no key). */
export function appOfStep(item: Pick<PaletteNodeItem, "type" | "app">): string | null {
  if (!item.type.startsWith("int:")) return null;
  return item.app ?? item.type.slice(4).split(".")[0] ?? null;
}
