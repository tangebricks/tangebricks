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

type StepKeys = { secretRefs: ReadonlyArray<Slot & { ref: string }>; workflows: ReadonlyArray<{ id: string; nodes: ReadonlyArray<{ id: string }> }> };

/**
 * An unbind op on the binding it means. Without a workflow (an undo of a bind made while one workflow had the id): the only
 * binding of that slot with the op's key, or, when the op names no key, that of the id's only step. With one: also a binding that names none, when
 * that workflow has the only step of the id. Otherwise the op is as it was given.
 */
export function onItsKey<T extends Slot & { ref?: string | undefined }>(state: StepKeys, op: T): T {
  if (op.targetKind !== "connection" || state.secretRefs.some((s) => isSameKeySlot(s, op))) return op;
  const owners = state.workflows.filter((wf) => wf.nodes.some((n) => n.id === op.targetId)).map((wf) => wf.id);
  const { workflowId, ...unnamed } = op;
  const slot = unnamed as Slot;
  const [found, ...more] = state.secretRefs.filter(
    (s) =>
      isSameKeySlot({ ...s, workflowId: undefined }, slot) &&
      (op.ref === undefined ? owners.length === 1 : s.ref === op.ref) &&
      (workflowId === undefined
        ? op.ref !== undefined || s.workflowId === owners[0]
        : s.workflowId === undefined && owners.length === 1 && owners[0] === workflowId),
  );
  return found && more.length === 0 ? ({ ...unnamed, ...ofWorkflow(found) } as T) : op;
}
