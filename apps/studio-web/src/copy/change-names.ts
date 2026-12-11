import type { Op } from "@tangebricks/blueprint";

// Story 13.3 (audit P1-6): the names a change's description uses for the workflows and steps it touches. A change's op
// names a workflow or a step by id; the lookup finds the name in the project's workflows, else in the names the
// timeline's own ops carried (a workflow added or renamed, a step added), so a removed workflow or step still reads by
// its name. Without a name the description says "a workflow" or "a step", never the id.

export interface ChangeNames {
  workflow?: (id: string) => string | undefined;
  step?: (workflowId: string, stepId: string) => string | undefined;
}

interface NamedWorkflow {
  id: string;
  name?: string;
  nodes?: ReadonlyArray<{ id: string; label?: string | null }>;
}

const stepKey = (workflowId: string, stepId: string) => `${workflowId}\u0000${stepId}`;

/** The names lookup: the project's workflows win; the ops (oldest first) fill in what the project no longer has. */
export function changeNames(workflows: readonly NamedWorkflow[] | null | undefined, ops: Iterable<Op> = []): ChangeNames {
  const workflowNames = new Map<string, string>();
  const stepNames = new Map<string, string>();
  const put = (map: Map<string, string>, key: string, name: string | null | undefined) => {
    const trimmed = name?.trim();
    if (trimmed) map.set(key, trimmed);
  };
  for (const op of ops) {
    if (op.type === "add_workflow") {
      put(workflowNames, op.workflow.id, op.workflow.name);
      for (const n of op.workflow.nodes ?? []) put(stepNames, stepKey(op.workflow.id, n.id), n.label);
    } else if (op.type === "rename_workflow") put(workflowNames, op.workflowId, op.name);
    else if (op.type === "add_node") put(stepNames, stepKey(op.workflowId, op.node.id), op.node.label);
    else if (op.type === "update_node") put(stepNames, stepKey(op.workflowId, op.nodeId), op.patch?.label ?? op.label ?? op.node?.label);
  }
  for (const wf of workflows ?? []) {
    put(workflowNames, wf.id, wf.name);
    for (const n of wf.nodes ?? []) put(stepNames, stepKey(wf.id, n.id), n.label);
  }
  return {
    workflow: (id) => workflowNames.get(id),
    step: (workflowId, stepId) => stepNames.get(stepKey(workflowId, stepId)),
  };
}

/** The lookup for a timeline (newest first, as the timeline lists it): its changes' ops are read oldest first. */
export function timelineChangeNames(
  workflows: readonly NamedWorkflow[] | null | undefined,
  entries: ReadonlyArray<{ kind: string; ops?: readonly Op[] }>,
): ChangeNames {
  const ops: Op[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) ops.push(...(entries[i]?.ops ?? []));
  return changeNames(workflows, ops);
}
