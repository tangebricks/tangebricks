// What a key is bound to: a setting of a brick, or a step. A step's key can name the step's workflow, since two workflows can each
// have a step of the same id; a binding without one was made while one workflow had the id.

interface Slot {
  targetKind: string;
  targetId: string;
  secretName: string;
  workflowId?: string | undefined;
}

export const isSameKeySlot = (a: Slot, b: Slot): boolean =>
  a.targetKind === b.targetKind && a.targetId === b.targetId && a.secretName === b.secretName && a.workflowId === b.workflowId;

/** The binding's workflow, for a copy of it that has the field only when the binding has. */
export const ofWorkflow = (s: { workflowId?: string | undefined }): { workflowId?: string } => (s.workflowId === undefined ? {} : { workflowId: s.workflowId });

type StepKeys = { secretRefs: readonly Slot[]; workflows: ReadonlyArray<{ id: string; nodes: ReadonlyArray<{ id: string }> }> };

/**
 * A bind or unbind op on the binding it means, when the step's key is bound with its workflow and the op has none, or the other way
 * round (an undo of a change made before a second workflow had the id). A bind never takes the key of one of two such steps.
 */
export function onItsKey<T extends Slot & { type: string }>(state: StepKeys, op: T): T {
  if (op.targetKind !== "connection" || state.secretRefs.some((s) => isSameKeySlot(s, op))) return op;
  const { workflowId, ...unnamed } = op;
  const owners = state.workflows.filter((wf) => wf.nodes.some((n) => n.id === op.targetId)).map((wf) => wf.id);
  if (workflowId !== undefined) {
    const isOnly = owners.length === 1 && owners[0] === workflowId;
    return isOnly && state.secretRefs.some((s) => isSameKeySlot(s, unnamed)) ? (unnamed as T) : op;
  }
  const named = state.secretRefs.filter((s) => s.workflowId !== undefined && isSameKeySlot({ ...s, workflowId: undefined }, op));
  if (named.length !== 1 || (op.type === "bind_secret_ref" && (owners.length !== 1 || owners[0] !== named[0]!.workflowId))) return op;
  return { ...op, workflowId: named[0]!.workflowId };
}
