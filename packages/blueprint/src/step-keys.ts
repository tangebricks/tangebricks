import type { Catalog } from "@tangebricks/assembler";
import { applyOps } from "./apply.ts";
import type { BindSecretRefOp, Op, UnbindSecretRefOp } from "./ops.ts";
import { isSameKeySlot, ofWorkflow } from "./key-slot.ts";
import { isTriggerStepType } from "./trigger.ts";
import type { BlueprintState, SecretRef } from "./schema.ts";

// Story 14.15: a saved key belongs to one step of one workflow, so it has to end with the step: another step that gets the id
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

type Slot = Pick<SecretRef, "targetKind" | "targetId" | "secretName" | "workflowId">;
const keyOf = (s: Slot) => JSON.stringify([s.targetKind, s.targetId, s.secretName, s.workflowId ?? null]);
/** What a step is, as far as its key goes: every action of one app takes the same account, and a start's key only checks who calls it. */
const kindOf = (type: string) => /^int:([^.]+)\./.exec(type)?.[1] ?? (isTriggerStepType(type) ? "start" : type);
/** Whether an app's address differs between two states (an imported API can be replaced): a key given for one is not for the other. */
function hasMoved(before: BlueprintState, after: BlueprintState, app: string): boolean {
  const [from, to] = [before, after].map((state) => state.integrations?.[app]?.manifest);
  const address = (m: typeof from) => JSON.stringify(m ? [m.baseUrl, [...m.allowedHosts].sort()] : null);
  return Boolean(from && to) && address(from) !== address(to);
}
/** The steps of an id a key can be for: the one in the workflow it names, or every one. */
const ownersOf = (steps: StepTypes, s: Slot): ReadonlyMap<string, string> | undefined => {
  const all = steps.get(s.targetId);
  if (s.workflowId === undefined) return all;
  const type = all?.get(s.workflowId);
  return type === undefined ? undefined : new Map([[s.workflowId, type]]);
};
/** The ids of the steps that applying `ops` (a revision's stored inverses) puts back: those the revision removed. */
export function stepsPutBackBy(ops: readonly unknown[]): string[] {
  return (ops as readonly Op[]).flatMap((op) => {
    if (op.type === "add_node") return [op.node.id];
    if (op.type === "add_workflow") return (op.workflow.nodes ?? []).map((n) => n.id);
    return op.type === "set_workflow_trigger" && op.step ? [op.step.id] : [];
  });
}

interface EndOptions {
  idPrefix: string;
  /** Whether this add_node undoes an earlier removal: the step gets back the key it had. */
  putsBack?: (op: Op) => boolean;
  /** Whether the project once had a step with this id that was removed. Without it, a key found with no step counts as left by one. */
  removedEarlier?: (stepId: string) => boolean;
}

const bare = ({ targetKind, targetId, secretName }: Slot): Slot => ({ targetKind, targetId, secretName });
const isStepKey = (s: SecretRef) => s.targetKind === "connection";

/**
 * The ops that end the keys no step should keep after `ops`: those of a step the batch removes, and those left under the id of a
 * step the batch adds. A key the batch itself binds is chosen, so it stays with a step that is there, and so does one that was
 * bound before the id's first step was added. A step that is removed and added again as the same kind of step in one batch is
 * the same step.
 */
function endedStepKeys(
  before: BlueprintState,
  after: BlueprintState,
  ops: readonly Op[],
  { idPrefix, putsBack, removedEarlier = () => true }: EndOptions,
): Array<UnbindSecretRefOp | BindSecretRefOp> {
  const [had, has] = [stepTypes(before), stepTypes(after)];
  const isThere = (s: Slot) => after.secretRefs.some((k) => isSameKeySlot(k, s));
  const chosen = new Set(ops.flatMap((op) => (op.type === "bind_secret_ref" && op.ref !== null && isThere(op) ? [keyOf(op)] : [])));
  const unbound = new Set(ops.flatMap((op) => (op.type === "unbind_secret_ref" || (op.type === "bind_secret_ref" && op.ref === null) ? [keyOf(op)] : [])));
  // `restore` is on the stored undo of a removal only.
  const isBack = (stepId: string) =>
    ops.some((op) => stepsPutBackBy([op]).includes(stepId) && (op.type === "add_node" ? putsBack?.(op) : (op as { restore?: boolean }).restore));
  const removed = new Set(
    ops.flatMap((op) => {
      if (op.type === "remove_node") return [op.nodeId];
      if (op.type === "remove_workflow") return before.workflows.find((wf) => wf.id === op.workflowId)?.nodes.map((n) => n.id) ?? [];
      return [];
    }),
  );
  const isBindOf = (op: Op, s: Slot): op is BindSecretRefOp => op.type === "bind_secret_ref" && op.ref !== null && keyOf(op) === keyOf(s);
  const lastBind = (s: Slot) => ops.findLastIndex((op) => isBindOf(op, s));
  /** Where the batch adds a step of this id to a workflow that is none of `owners`; -1 when it does not. */
  const addedAt = (stepId: string, owners: ReadonlyMap<string, string>) =>
    ops.findIndex(
      (op) => stepsPutBackBy([op]).includes(stepId) && !owners.has(op.type === "add_workflow" ? op.workflow.id : (op as { workflowId: string }).workflowId),
    );
  const ends = (s: SecretRef): boolean => {
    const owners = ownersOf(had, s);
    const now = ownersOf(has, s);
    // The key of the same setting that was chosen last, with or without the workflow's name, is the one the step has.
    const other = now?.size === 1 ? (s.workflowId === undefined ? { ...s, workflowId: [...now.keys()][0]! } : bare(s)) : null;
    if (other && !chosen.has(keyOf(s)) && chosen.has(keyOf(other)) && (s.workflowId === undefined || has.get(s.targetId)?.size === 1)) {
      return true;
    }
    // Chosen for a step that the batch removes, before it adds one of that id to another workflow: not for that one.
    const moved = owners && now && s.workflowId === undefined && ![...owners.keys()].some((id) => now.has(id));
    if (moved && !isBack(s.targetId) && lastBind(s) < addedAt(s.targetId, owners)) return true;
    if (chosen.has(keyOf(s)) && now) return false;
    // Nobody had the step: the key was left by one removed earlier. (A key bound to something else than a step is not touched.)
    if (!owners) return now ? removedEarlier(s.targetId) && !isBack(s.targetId) : chosen.has(keyOf(s)) && removed.has(s.targetId);
    // The id was in two workflows and one of them is gone: whose key it was can't be told, so the other does not get it.
    for (const [workflowId, type] of owners) {
      const current = now?.get(workflowId);
      if (current === undefined) return true;
      // Another kind of step now (or removed and made anew as another action): it was given no key.
      if (current !== type && (removed.has(s.targetId) || kindOf(current) !== kindOf(type))) return true;
      if (hasMoved(before, after, kindOf(type))) return true;
    }
    return false;
  };
  const made: Array<Omit<UnbindSecretRefOp, "opId"> | Omit<BindSecretRefOp, "opId">> = [];
  const unbind = (s: SecretRef) => made.push({ type: "unbind_secret_ref", ...bare(s), ...ofWorkflow(s) });
  const bind = (s: SecretRef, workflowId: string) => made.push({ type: "bind_secret_ref", ref: s.ref, ...bare(s), workflowId });
  const isTaken = (s: SecretRef, workflowId: string) => after.secretRefs.some((o) => isSameKeySlot(o, { ...bare(s), workflowId }));

  // An id that a second workflow gets with this batch: the key of the step that had it names that step's workflow from now on,
  // and a key the batch binds to the id after adding the step is for the step it adds.
  const settled = new Set<string>();
  for (const s of [...before.secretRefs, ...after.secretRefs].filter((k) => isStepKey(k) && k.workflowId === undefined)) {
    const [owners, now] = [had.get(s.targetId), has.get(s.targetId)];
    const key = keyOf(s);
    if (settled.has(key) || owners?.size !== 1 || !now || now.size < 2) continue;
    const [[workflowId, type]] = [...owners] as [[string, string]];
    // Put back with a step while the other step's key names its workflow: it was bound while two had the id, and used by none.
    if (isBack(s.targetId) && lastBind(s) < addedAt(s.targetId, owners) && before.secretRefs.some((k) => isSameKeySlot(k, { ...bare(s), workflowId })))
      continue;
    settled.add(key);
    const [old, current] = [before.secretRefs, after.secretRefs].map((refs) => refs.find((k) => isSameKeySlot(k, s)));
    const added = [...now.keys()].filter((id) => id !== workflowId);
    const there = now.get(workflowId);
    const stays = there !== undefined && kindOf(there) === kindOf(type) && !removed.has(s.targetId) && !hasMoved(before, after, kindOf(type));
    // Bound before the second step was there: chosen for the first one. An undo of a removal binds first and then adds.
    const start = addedAt(s.targetId, owners);
    const isForAdded = chosen.has(key) && (lastBind(s) > start || isBack(s.targetId));
    const first = isForAdded && !isBack(s.targetId) ? ops.slice(0, start).findLast((op): op is BindSecretRefOp => isBindOf(op, s)) : undefined;
    // For which of several added steps it was chosen can't be told: it stays as it is, used by none, and Studio asks.
    if (current && (!isForAdded || added.length === 1)) unbind(current);
    if (current && chosen.has(key) && !isForAdded && there !== undefined && !isTaken(s, workflowId)) bind(current, workflowId);
    else if (first && there !== undefined && !isTaken(s, workflowId)) bind({ ...bare(s), ref: first.ref! }, workflowId);
    else if (old && !unbound.has(key) && stays && !isTaken(s, workflowId)) bind(old, workflowId);
    if (current && isForAdded && added.length === 1 && !isTaken(s, added[0]!)) bind(current, added[0]!);
  }

  // An undo of that takes the workflow's name off the key; while another workflow still has the id, the key keeps it.
  for (const s of after.secretRefs.filter((k) => isStepKey(k) && k.workflowId === undefined && chosen.has(keyOf(k)) && !settled.has(keyOf(k)))) {
    const now = has.get(s.targetId);
    const was = before.secretRefs.find((k) => k.ref === s.ref && k.workflowId !== undefined && isSameKeySlot(bare(k), bare(s)) && unbound.has(keyOf(k)));
    if (!was || !now || now.size < 2 || !now.has(was.workflowId!) || isTaken(s, was.workflowId!)) continue;
    settled.add(keyOf(s));
    unbind(s);
    bind(s, was.workflowId!);
  }

  for (const s of after.secretRefs) if (isStepKey(s) && !settled.has(keyOf(s)) && ends(s)) unbind(s);
  return made.map((op, i) => ({ opId: `${idPrefix}-${i + 1}`, ...op }));
}

/**
 * A proposal's ops, where a key bound after a step is added with an id that the project has already names that step's workflow:
 * each op can be accepted without the others.
 */
export function withKeysOfAddedSteps(state: Pick<BlueprintState, "workflows">, ops: readonly Op[]): Op[] {
  const [had, added] = [stepTypes(state), new Map<string, Set<string>>()];
  return ops.map((op) => {
    if (op.type === "add_node" || op.type === "add_workflow" || (op.type === "set_workflow_trigger" && op.step)) {
      const workflowId = op.type === "add_workflow" ? op.workflow.id : op.workflowId;
      for (const id of stepsPutBackBy([op])) if (!had.get(id)?.has(workflowId)) added.set(id, (added.get(id) ?? new Set<string>()).add(workflowId));
    }
    if (op.type !== "bind_secret_ref" || op.targetKind !== "connection" || op.workflowId !== undefined || !had.has(op.targetId)) return op;
    const to = [...(added.get(op.targetId) ?? [])];
    return to.length === 1 ? { ...op, workflowId: to[0]! } : op;
  });
}

/** The batch with the ops that end the keys of its removed and changed steps, and that say whose key it is once two have the id; the batch as it is when it can't be applied. */
export function withEndedStepKeys(
  state: BlueprintState,
  ops: readonly Op[],
  catalog: Catalog,
  options: EndOptions & { nodeRegistry?: Parameters<typeof applyOps>[3] },
): Op[] {
  if (!state.secretRefs.some(isStepKey) && !ops.some((op) => op.type === "bind_secret_ref")) return [...ops];
  const applied = applyOps(state, ops, catalog, options.nodeRegistry);
  return applied.ok ? [...ops, ...endedStepKeys(state, applied.state, ops, options)] : [...ops];
}

/**
 * The keys an imported project gets. A name the file brings that no key is `saved` under here stays, as what is still to be
 * saved. A saved key stays only where the project already has it: for the same brick, or the same step of the same workflow. For
 * anything else it is left out, so somebody is asked to choose; and so is a key for a step that the file does not have.
 */
export function keysKeptByImport(target: BlueprintState, current: BlueprintState, saved: ReadonlySet<string>): SecretRef[] {
  const [had, has] = [stepTypes(current), stepTypes(target)];
  return target.secretRefs.flatMap((s): SecretRef[] => {
    if (isStepKey(s) && !ownersOf(has, s)) return [];
    if (!saved.has(s.ref)) return [s];
    if (!isStepKey(s)) {
      const isThere = [current, target].every((state) => state.bricks.some((b) => b.id === s.targetId));
      return isThere && current.secretRefs.some((k) => k.ref === s.ref && isSameKeySlot(k, s)) ? [s] : [];
    }
    // Whose it is, as the file says: by the workflow's name, or as the one step that has the id there.
    const now = ownersOf(has, s);
    if (now?.size !== 1 && s.workflowId === undefined && had.get(s.targetId)?.size !== 1) return [];
    const workflowId = now?.size === 1 ? [...now.keys()][0]! : [...had.get(s.targetId)!.keys()][0]!;
    const type = had.get(s.targetId)?.get(workflowId);
    if (type === undefined) return [];
    const [isShared, wasShared] = [has, had].map((steps) => steps.get(s.targetId)!.size > 1);
    const isHeld = current.secretRefs.some(
      (k) => k.ref === s.ref && isSameKeySlot(bare(k), bare(s)) && (k.workflowId === workflowId || (k.workflowId === undefined && !wasShared)),
    );
    const kind = now?.get(workflowId);
    if (!isHeld || kind === undefined || kindOf(kind) !== kindOf(type)) return [];
    // The app itself can come with the file: one with another address is another app.
    const app = kindOf(type);
    if (Boolean(current.integrations?.[app]) !== Boolean(target.integrations?.[app]) || hasMoved(current, target, app)) return [];
    return [isShared ? { ...s, workflowId } : s];
  });
}
