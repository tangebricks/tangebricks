import { computeSemanticDiff, normalizeBlueprintState, plainName, plainStepName, triggerKindOf } from "@tangebricks/blueprint";
import type { AssetsDiff, IntegrationsDiff, Op } from "@tangebricks/blueprint";
import { OBJECT_KIND } from "../../copy/changes.ts";
import { triggerTagText } from "../../copy/workflows.ts";
import type { ProposalRecord } from "../../types.ts";
import type { DiffChange } from "../../ui/diff-row.tsx";

// Story 8.4 (EXPERIENCE.md Inbox; component-specs 16): the changes of a suggested change as diff rows, grouped by the
// object they touch (a workflow, a data table, a brick, sign-in, a secret...). One row per change the agent sent (one
// op), so a checkbox chooses exactly what a partial accept sends (`opIds`). Names come from the server's data on the
// proposal: the proposed blueprint and its semantic diff (workflow names, step labels, the values before). Nothing here
// judges risk (AD-9).

type Workflowish = { id: string; name?: string; nodes?: Array<{ id: string; type?: string; label?: string; data?: unknown }>; edges?: unknown[] };

/** The workflows a proposal knows about: the proposed state's, then the ones its diff removes. */
function workflowsOf(proposal: ProposalRecord): Workflowish[] {
  const state = (proposal.proposedState ?? {}) as { workflows?: unknown };
  const list = Array.isArray(state.workflows) ? (state.workflows as Workflowish[]) : [];
  const removed = Array.isArray(proposal.diff?.workflows?.removed) ? (proposal.diff.workflows.removed as Workflowish[]) : [];
  return [...list, ...removed];
}

/**
 * Story 8.5 (review fix 1): the public page files and imported APIs a suggestion changes, for the code review before
 * Accept: from the server's semantic diff, or, when the record carries none, worked out from the project's state now to
 * the proposed state (as the canvas preview does). Nothing when it changes neither.
 */
export function codeReviewOf(proposal: ProposalRecord, base: unknown): { assets?: AssetsDiff; integrations?: IntegrationsDiff } {
  const touches = (proposal.ops ?? []).some((op) => op.type === "set_assets" || op.type === "set_integration");
  if (!touches) return {};
  if (proposal.diff) return { assets: proposal.diff.assets, integrations: proposal.diff.integrations };
  if (!base || !proposal.proposedState) return {};
  try {
    const diff = computeSemanticDiff(
      normalizeBlueprintState(base as Parameters<typeof normalizeBlueprintState>[0]),
      normalizeBlueprintState(proposal.proposedState as Parameters<typeof normalizeBlueprintState>[0]),
    );
    return { assets: diff.assets, integrations: diff.integrations };
  } catch {
    return {};
  }
}

/** A value on one line when it is short, else indented over several lines (the row then expands into a diff). */
export function valueText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  const compact = JSON.stringify(value);
  if (compact === undefined) return undefined;
  return compact.length <= 60 ? compact : JSON.stringify(value, null, 2);
}

function hasKeys(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

/** Looks up names in the proposal: a workflow's name and a step's label, falling back to the id as words. */
function namer(proposal: ProposalRecord) {
  const workflows = workflowsOf(proposal);
  const updated = Array.isArray(proposal.diff?.workflows?.updated) ? proposal.diff.workflows.updated : [];
  const workflow = (id: string) => {
    const name = workflows.find((wf) => wf.id === id)?.name;
    return typeof name === "string" && name.trim() ? name.trim() : plainName(id) || id;
  };
  /** A step, as it is after the change, or as it was (a removed step). */
  const findNode = (workflowId: string, nodeId: string) => {
    const now = workflows.find((wf) => wf.id === workflowId)?.nodes?.find((n) => n.id === nodeId);
    if (now) return now;
    const change = updated.find((u) => u.id === workflowId);
    const before = change?.nodesRemoved.find((n) => n.id === nodeId) ?? change?.nodesUpdated.find((n) => n.id === nodeId)?.before;
    if (before) return before;
    // A step this same suggestion adds.
    for (const op of proposal.ops ?? []) if (op.type === "add_node" && op.workflowId === workflowId && op.node.id === nodeId) return op.node;
    return undefined;
  };
  const step = (workflowId: string, nodeId: string) => {
    const node = findNode(workflowId, nodeId);
    return node ? plainStepName({ type: node.type ?? "", label: node.label }, nodeId) : plainName(nodeId) || nodeId;
  };
  /** A step's settings before the suggested change (from the diff), when it changed. */
  const stepBefore = (workflowId: string, nodeId: string) => updated.find((u) => u.id === workflowId)?.nodesUpdated.find((n) => n.id === nodeId)?.before;
  /** The source and target of an edge, from the workflow after or the edges the diff removes. */
  const edge = (workflowId: string, edgeId: string) => {
    const edges = (workflows.find((wf) => wf.id === workflowId)?.edges ?? []) as Array<{ id: string; source: string; target: string }>;
    const removed = updated.find((u) => u.id === workflowId)?.edgesRemoved ?? [];
    return [...edges, ...removed].find((e) => e.id === edgeId);
  };
  return { workflow, step, stepBefore, edge };
}

/** The settings an update_node op leaves on the step: the data it sets, in whichever shape the op carries it. */
function nodeDataAfter(op: Extract<Op, { type: "update_node" }>): unknown {
  return op.data ?? op.patch?.data ?? op.node?.data;
}

/** The step's name after an update_node op: its new label when the op sets one. */
function nodeLabelAfter(op: Extract<Op, { type: "update_node" }>): string | null {
  const label = op.label ?? op.patch?.label ?? op.node?.label;
  return typeof label === "string" && label.trim() ? label.trim() : null;
}

/** One change as a diff row, under the object it touches. */
/** A workflow's name in the project as it is now (before the suggestion), if it has one. */
/** A workflow's trigger as the project has it now, in the trigger tag's words (its record, as the op sets it). */
function triggerNow(base: unknown, workflowId: string): string | undefined {
  const list = (base as { workflows?: unknown } | null | undefined)?.workflows;
  if (!Array.isArray(list)) return undefined;
  const wf = (list as Array<{ id?: unknown; trigger?: unknown }>).find((w) => w?.id === workflowId);
  if (!wf) return undefined;
  const trigger = wf.trigger as Parameters<typeof triggerKindOf>[0];
  return triggerTagText(triggerKindOf(trigger));
}

function nameNow(base: unknown, workflowId: string): string | undefined {
  const list = (base as { workflows?: unknown } | null | undefined)?.workflows;
  if (!Array.isArray(list)) return undefined;
  const name = (list as Workflowish[]).find((wf) => wf?.id === workflowId)?.name;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

function changeRow(op: Op, proposal: ProposalRecord, names = namer(proposal), base: unknown = null): DiffChange {
  const id = op.opId;
  const brick = (brickId: string) => ({ type: OBJECT_KIND.brick, name: plainName(brickId) || brickId });
  const workflow = (workflowId: string) => ({ type: OBJECT_KIND.workflow, name: names.workflow(workflowId) });
  switch (op.type) {
    case "enable_brick":
      return { id, kind: "added", object: brick(op.brickId), type: "Brick", name: "Turn on", ...(hasKeys(op.config) ? { after: valueText(op.config) } : {}) };
    case "configure_brick": {
      const before = proposal.diff?.bricks?.updated?.find((b) => b.id === op.brickId)?.before.config;
      return {
        id,
        kind: "changed",
        object: brick(op.brickId),
        type: "Settings",
        name: Object.keys(op.config).join(", ") || "Settings",
        ...(before !== undefined ? { before: valueText(before) } : {}),
        after: valueText(op.config),
      };
    }
    case "remove_brick":
      return { id, kind: "removed", object: brick(op.brickId), type: "Brick", name: "Turn off" };
    case "set_identity": {
      const from = proposal.diff?.identity?.from;
      return {
        id,
        kind: "changed",
        object: { type: OBJECT_KIND.identity, name: "Sign-in" },
        type: "Brick",
        name: plainName(op.identity) || op.identity,
        ...(from ? { before: from } : {}),
        after: op.identity,
      };
    }
    case "add_entity":
      return {
        id,
        kind: "added",
        object: { type: OBJECT_KIND.table, name: op.entity.name },
        type: "Data table",
        name: "Add",
        after: op.entity.fields.map((f) => f.name).join(", ") || "No fields",
      };
    case "update_entity": {
      const change = proposal.diff?.entities?.updated?.find((e) => e.name === op.entity.name);
      const after = op.entity.fields.map((f) => f.name);
      const before = change ? [...after.filter((n) => !change.fieldsAdded.some((f) => f.name === n)), ...change.fieldsRemoved.map((f) => f.name)] : undefined;
      return {
        id,
        kind: "changed",
        object: { type: OBJECT_KIND.table, name: op.entity.name },
        type: "Fields",
        name: change
          ? [...change.fieldsAdded, ...change.fieldsRemoved]
              .map((f) => f.name)
              .concat(change.fieldsUpdated.map((f) => f.name))
              .join(", ") || "Fields"
          : "Fields",
        ...(before ? { before: before.join(", ") || "No fields" } : {}),
        after: after.join(", ") || "No fields",
      };
    }
    case "remove_entity":
      return { id, kind: "removed", object: { type: OBJECT_KIND.table, name: op.name }, type: "Data table", name: "Remove" };
    case "add_workflow":
      return {
        id,
        kind: "added",
        object: { type: OBJECT_KIND.workflow, name: op.workflow.name },
        type: "Workflow",
        name: "Add",
        after: (op.workflow.nodes ?? []).length === 1 ? "1 step" : `${(op.workflow.nodes ?? []).length} steps`,
      };
    case "remove_workflow":
      return { id, kind: "removed", object: workflow(op.workflowId), type: "Workflow", name: "Remove" };
    case "rename_workflow": {
      // Story 9.4 review: the old name comes from the project as it is now; once accepted it is the new name, so then
      // there is no before to show.
      const after = op.name.trim();
      const old = nameNow(base, op.workflowId);
      return {
        id,
        kind: "changed",
        object: workflow(op.workflowId),
        type: "Workflow",
        name: "Rename",
        ...(old && old !== after ? { before: old } : {}),
        after,
      };
    }
    case "set_workflow_trigger": {
      // Story 9.5: the trigger before (the project as it is now) and after, in the trigger tag's words.
      const old = triggerNow(base, op.workflowId);
      if (op.trigger === null && op.step === null) {
        return { id, kind: "removed", object: workflow(op.workflowId), type: "Trigger", name: "Remove", ...(old ? { before: old } : {}) };
      }
      const after = triggerTagText(triggerKindOf(op.trigger));
      return {
        id,
        kind: "changed",
        object: workflow(op.workflowId),
        type: "Trigger",
        name: "Set",
        ...(old && old !== after ? { before: old } : {}),
        after,
      };
    }
    case "add_node":
      return {
        id,
        kind: "added",
        object: workflow(op.workflowId),
        type: "Step",
        name: plainStepName({ type: op.node.type, label: op.node.label ?? undefined }, op.node.id),
        after: plainName(op.node.type) || op.node.type,
      };
    case "update_node": {
      const before = names.stepBefore(op.workflowId, op.nodeId);
      const data = nodeDataAfter(op);
      const label = nodeLabelAfter(op);
      const stepName = before ? plainStepName({ type: before.type, label: before.label ?? undefined }, op.nodeId) : names.step(op.workflowId, op.nodeId);
      return {
        id,
        kind: "changed",
        object: workflow(op.workflowId),
        type: "Step",
        name: stepName,
        ...(data !== undefined
          ? { ...(before ? { before: valueText(before.data ?? {}) } : {}), after: valueText(data) }
          : label
            ? { before: stepName, after: label }
            : {}),
      };
    }
    case "remove_node":
      return { id, kind: "removed", object: workflow(op.workflowId), type: "Step", name: names.step(op.workflowId, op.nodeId) };
    case "connect_edges":
      return {
        id,
        kind: "added",
        object: workflow(op.workflowId),
        type: op.edges.length === 1 ? "Connection" : "Connections",
        name: op.edges.map((e) => `${names.step(op.workflowId, e.source)} to ${names.step(op.workflowId, e.target)}`).join(", "),
      };
    case "disconnect_edge": {
      const edge = names.edge(op.workflowId, op.edgeId);
      return {
        id,
        kind: "removed",
        object: workflow(op.workflowId),
        type: "Connection",
        name: edge ? `${names.step(op.workflowId, edge.source)} to ${names.step(op.workflowId, edge.target)}` : op.edgeId,
      };
    }
    case "bind_secret_ref":
      return {
        id,
        kind: "added",
        object: { type: OBJECT_KIND.secret, name: op.secretName },
        type: "Used by",
        name: plainName(op.targetId) || op.targetId,
      };
    case "unbind_secret_ref":
      return {
        id,
        kind: "removed",
        object: { type: OBJECT_KIND.secret, name: op.secretName },
        type: "Used by",
        name: plainName(op.targetId) || op.targetId,
      };
    case "set_metadata":
      return {
        id,
        kind: "changed",
        object: { type: OBJECT_KIND.project, name: "Project details" },
        type: "Details",
        name:
          Object.keys(op.metadata)
            .map((k) => plainName(k))
            .join(", ") || "Details",
        after: valueText(op.metadata),
      };
    case "set_assets": {
      const n = Object.keys(op.assets).length;
      return {
        id,
        kind: n === 0 ? "removed" : "changed",
        object: { type: OBJECT_KIND.assets, name: "Static files" },
        type: "Files",
        name: n === 0 ? "Remove all" : n === 1 ? "1 file" : `${n} files`,
      };
    }
    case "set_integration":
      return {
        id,
        kind: op.integration ? "added" : "removed",
        object: { type: OBJECT_KIND.integration, name: plainName(op.app) || op.app },
        type: "Imported API",
        name: op.integration ? "Import" : "Remove",
      };
    default: {
      const unknown = op as { opId: string };
      return { id: unknown.opId, kind: "changed", object: { type: OBJECT_KIND.project, name: "Project" }, type: "Change", name: "Change the project" };
    }
  }
}

/** Every change of a suggested change as diff rows, in the order the agent sent them (the list groups them). */
export function changeRows(proposal: ProposalRecord, base: unknown = null): DiffChange[] {
  const names = namer(proposal);
  return (proposal.ops ?? []).map((op) => changeRow(op, proposal, names, base));
}

/** The objects the changes touch, in first-seen order ("Invoice billing workflow", "invoices data table"). */
export function touchedObjects(rows: readonly DiffChange[]): Array<DiffChange["object"]> {
  const seen = new Map<string, DiffChange["object"]>();
  for (const row of rows) {
    const key = `${row.object.type}\u0000${row.object.name}`;
    if (!seen.has(key)) seen.set(key, row.object);
  }
  return [...seen.values()];
}

/** The workflow a canvas preview should open on: the first workflow a change touches, if any. */
export function canvasWorkflowOf(proposal: ProposalRecord): string | null {
  for (const op of proposal.ops ?? []) {
    switch (op.type) {
      case "add_workflow":
        return op.workflow.id;
      case "rename_workflow":
      case "set_workflow_trigger":
      case "add_node":
      case "update_node":
      case "remove_node":
      case "connect_edges":
      case "disconnect_edge":
        return op.workflowId;
      default:
        break;
    }
  }
  return null;
}
