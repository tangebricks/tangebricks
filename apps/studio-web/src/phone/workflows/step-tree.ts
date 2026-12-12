import { stepOutputLabel } from "../../copy/workflows.ts";
import type { WorkflowEdge, WorkflowNode } from "../../types.ts";

// Story 12.10: a workflow's steps as an ordered, read-only list, worked out from the blueprint's nodes and edges alone
// (never from the canvas). From the trigger step, each step is followed by the steps it leads to; a step's branch
// outputs (an If's true and false, a Switch's cases, any other named output) become labelled, indented branches. A
// step reached a second time (two branches meeting again) is listed once, and then named where the other branch joins
// it. Steps that nothing leads to start lists of their own after the trigger's, in canvas order; steps left over (a
// loop with no way in) come last, as not connected.

/** One row of the list: a step with its branches, or a pointer to a step already listed above. */
export type StepItem = { kind: "step"; node: WorkflowNode; branches: StepBranch[] } | { kind: "joins"; node: WorkflowNode };

interface StepBranch {
  /** The output the branch leaves by ("true", "false", a case). */
  handle: string;
  /** What the branch is called on the phone ("If yes", "Case refund", "Otherwise"). */
  label: string;
  steps: StepItem[];
}

export interface StepTree {
  /** From the trigger (or the first unconnected start), in order. */
  steps: StepItem[];
  /** Steps nothing reaches from a start (a loop with no way in). */
  unconnected: StepItem[];
}

/** An output that is the straight path on, not a branch. */
const STRAIGHT = new Set(["out", "output", "next", "default-out"]);

/** A branch output's name on the phone: yes and no for an If; a Switch's case, or Otherwise; else the output's own label. */
export function branchLabel(handle: string, nodeType: string, portLabel?: string): string {
  const word = stepOutputLabel(handle, portLabel);
  if (word === "yes") return "If yes";
  if (word === "no") return "If no";
  if (/switch/i.test(nodeType)) return handle === "default" ? "Otherwise" : `Case ${handle}`;
  return `When ${word}`;
}

/** Branches read yes, then no, then the cases by name, then Otherwise. */
function branchRank(handle: string): number {
  const key = handle.toLowerCase();
  if (key === "true" || key === "yes") return 0;
  if (key === "false" || key === "no") return 1;
  return key === "default" ? 3 : 2;
}

const byPlace = (nodes: Map<string, WorkflowNode>) => (a: string, b: string) => {
  const pa = nodes.get(a)?.position;
  const pb = nodes.get(b)?.position;
  if (pa && pb && (pa.y !== pb.y || pa.x !== pb.x)) return pa.y - pb.y || pa.x - pb.x;
  if (pa && !pb) return -1;
  if (!pa && pb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

export function stepTree(
  workflow: { nodes: readonly WorkflowNode[]; edges: readonly WorkflowEdge[] },
  isTrigger: (type: string) => boolean,
  portLabel: (nodeType: string, handle: string) => string | undefined = () => undefined,
): StepTree {
  const nodes = new Map(workflow.nodes.map((node) => [node.id, node]));
  const order = byPlace(nodes);
  const outgoing = new Map<string, Map<string, string[]>>();
  const incoming = new Set<string>();
  for (const edge of workflow.edges) {
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue;
    const handle = edge.sourceHandle && !STRAIGHT.has(edge.sourceHandle) ? edge.sourceHandle : "";
    const groups = outgoing.get(edge.source) ?? new Map<string, string[]>();
    groups.set(handle, [...(groups.get(handle) ?? []), edge.target]);
    outgoing.set(edge.source, groups);
    incoming.add(edge.target);
  }
  const listed = new Set<string>();

  const sequence = (ids: readonly string[]): StepItem[] => {
    const items: StepItem[] = [];
    const queue = [...ids].sort(order);
    while (queue.length > 0) {
      const id = queue.shift()!;
      const node = nodes.get(id)!;
      if (listed.has(id)) {
        items.push({ kind: "joins", node });
        continue;
      }
      listed.add(id);
      const groups = outgoing.get(id) ?? new Map<string, string[]>();
      const branches: StepBranch[] = [];
      const handles = [...groups.keys()].filter(Boolean).sort((a, b) => branchRank(a) - branchRank(b) || (a < b ? -1 : a > b ? 1 : 0));
      for (const handle of handles) {
        const targets = groups.get(handle) ?? [];
        branches.push({ handle, label: branchLabel(handle, node.type, portLabel(node.type, handle)), steps: sequence(targets) });
      }
      items.push({ kind: "step", node, branches });
      // The straight path goes on at this level, before anything queued after this step.
      queue.unshift(...[...(groups.get("") ?? [])].sort(order));
    }
    return items;
  };

  const all = [...nodes.keys()].sort(order);
  const triggers = all.filter((id) => isTrigger(nodes.get(id)!.type));
  const starts = all.filter((id) => !incoming.has(id) && !triggers.includes(id));
  const steps = sequence([...triggers]);
  for (const id of starts) if (!listed.has(id)) steps.push(...sequence([id]));
  const unconnected: StepItem[] = [];
  for (const id of all) if (!listed.has(id)) unconnected.push(...sequence([id]));
  return { steps, unconnected };
}
