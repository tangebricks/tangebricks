import type { Catalog } from "@tangebricks/assembler";
import { applyOps } from "./apply.ts";
import type { Op, UnbindSecretRefOp } from "./ops.ts";
import type { BlueprintState, SecretRef } from "./schema.ts";

// Story 14.15: a key is bound to a step by the step's id alone, so it has to end with the step: another step that gets the id
// later was given no key by anyone. The ends are ops of the same batch. A stored revision replays as it was made, and its
// inverse brings the step back with its key.

type StepTypes = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** For each step id the workflows that have such a step, with its type. */
function stepTypes(state: Pick<BlueprintState, "workflows">): StepTypes {
  const steps = new Map<string, Map<string, string>>();
  for (const wf of state.workflows) {
    for (const node of wf.nodes) steps.set(node.id, (steps.get(node.id) ?? new Map<string, string>()).set(wf.id, node.type));
  }
  return steps;
}

const keyOf = (s: { targetKind: string; targetId: string; secretName: string }) => JSON.stringify([s.targetKind, s.targetId, s.secretName]);
const isStepKey = (s: SecretRef) => s.targetKind === "connection";

/**
 * The ops that end the keys no step should keep after `ops`: those of a step the batch removes, and those left under the id of a
 * step the batch adds. A key the batch itself binds is chosen, so it stays with a step that is there. A step that is
 * removed and added again as the same kind of step in one batch is the same step. `putsBack` says of an add_node that it
 * undoes an earlier removal: the step gets back the key it had.
 */
function endedStepKeys(
  before: BlueprintState,
  after: BlueprintState,
  ops: readonly Op[],
  { idPrefix, putsBack }: { idPrefix: string; putsBack?: (op: Op) => boolean },
): UnbindSecretRefOp[] {
  const [had, has] = [stepTypes(before), stepTypes(after)];
  const chosen = new Set(ops.flatMap((op) => (op.type === "bind_secret_ref" && op.ref !== null ? [keyOf(op)] : [])));
  // `restore` is on the stored undo of a removal only.
  const back = new Set(
    ops.flatMap((op) => {
      if (op.type === "add_node") return putsBack?.(op) ? [op.node.id] : [];
      if (op.type === "add_workflow") return op.restore ? (op.workflow.nodes ?? []).map((n) => n.id) : [];
      return op.type === "set_workflow_trigger" && op.restore && op.step ? [op.step.id] : [];
    }),
  );
  const removed = new Set(
    ops.flatMap((op) => {
      if (op.type === "remove_node") return [op.nodeId];
      if (op.type === "remove_workflow") return before.workflows.find((wf) => wf.id === op.workflowId)?.nodes.map((n) => n.id) ?? [];
      return [];
    }),
  );
  const ends = (s: SecretRef): boolean => {
    const owners = had.get(s.targetId);
    const now = has.get(s.targetId);
    if (chosen.has(keyOf(s)) && now) return false;
    // Nobody had the step: the key was left by one removed earlier. (A key bound to something else than a step is not touched.)
    if (!owners) return now ? !back.has(s.targetId) : chosen.has(keyOf(s)) && removed.has(s.targetId);
    // The id was in two workflows and one of them is gone: whose key it was can't be told, so the other does not get it.
    for (const [workflowId, type] of owners) {
      const current = now?.get(workflowId);
      if (current === undefined || (current !== type && removed.has(s.targetId))) return true;
    }
    return false;
  };
  return after.secretRefs
    .filter((s) => isStepKey(s) && ends(s))
    .map((s, i) => ({ opId: `${idPrefix}-${i + 1}`, type: "unbind_secret_ref", targetKind: s.targetKind, targetId: s.targetId, secretName: s.secretName }));
}

/** The batch with the ops that end the keys of its removed steps; the batch as it is when it can't be applied. */
export function withEndedStepKeys(
  state: BlueprintState,
  ops: readonly Op[],
  catalog: Catalog,
  options: { idPrefix: string; putsBack?: (op: Op) => boolean; nodeRegistry?: Parameters<typeof applyOps>[3] },
): Op[] {
  if (!state.secretRefs.some(isStepKey) && !ops.some((op) => op.type === "bind_secret_ref")) return [...ops];
  const applied = applyOps(state, ops, catalog, options.nodeRegistry);
  return applied.ok ? [...ops, ...endedStepKeys(state, applied.state, ops, options)] : [...ops];
}
