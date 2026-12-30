// Story 14.15: a step's key ends with the step.
import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { applyOps, createEmptyBlueprint, withEndedStepKeys } from "../src/index.ts";
import type { BlueprintState, Op } from "../src/index.ts";

const node = (id: string, type = "core.http_request") => ({ id, type, data: {} });
const workflow = (id: string, ids: string[]) => ({
  id,
  name: id,
  trigger: "manual" as const,
  nodes: [node(`${id}_start`, "trigger.manual"), ...ids.map((n) => node(n))],
  edges: [],
});
const bind = (targetId: string, ref: string, secretName = "AUTHORIZATION_BEARER") => ({
  type: "bind_secret_ref",
  targetKind: "connection",
  targetId,
  secretName,
  ref,
});
const removeStep = (nodeId: string, workflowId = "wf_a") => ({ type: "remove_node", workflowId, nodeId });
const addStep = (nodeId: string, type?: string, workflowId = "wf_a") => ({ type: "add_node", workflowId, node: node(nodeId, type) });

let n = 0;
const numbered = (ops: object[]) => ops.map((op) => ({ opId: `op-${++n}`, ...op })) as unknown as Op[];
function commit(state: BlueprintState, ops: object[], putsBack?: (op: Op) => boolean) {
  const all = withEndedStepKeys(state, numbered(ops), catalog, { idPrefix: "end", ...(putsBack ? { putsBack } : {}) });
  const applied = applyOps(state, all, catalog);
  if (!applied.ok) throw new Error(JSON.stringify(applied.errors));
  return applied;
}
const keys = (state: BlueprintState) => state.secretRefs.map((s) => `${s.targetId}:${s.ref}`).sort();
const start = () =>
  commit(createEmptyBlueprint("p"), [{ type: "add_workflow", workflow: workflow("wf_a", ["x", "y"]) }, bind("x", "sec_x"), bind("y", "sec_y")]).state;

describe("a removed step's key", () => {
  test("ends with the step, and with its workflow; the other steps keep theirs", () => {
    expect(keys(commit(start(), [removeStep("x")]).state)).toEqual(["y:sec_y"]);
    expect(keys(commit(start(), [{ type: "remove_workflow", workflowId: "wf_a" }]).state)).toEqual([]);
  });

  test("comes back when the removal is undone", () => {
    const before = start();
    for (const removal of [removeStep("x"), { type: "remove_workflow", workflowId: "wf_a" }]) {
      const removed = commit(before, [removal]);
      expect(commit(removed.state, removed.inverseOps).state).toEqual(before);
    }
  });

  test("is not given to a step added with that id, in a later batch or in the same one", () => {
    const removed = commit(start(), [removeStep("x")]).state;
    expect(keys(commit(removed, [addStep("x")]).state)).toEqual(["y:sec_y"]);
    expect(keys(commit(start(), [removeStep("x"), addStep("x", "core.noop")]).state)).toEqual(["y:sec_y"]);
  });

  test("that was left by an older removal is not given to a new step, but to the one that is put back", () => {
    const left = applyOps(start(), numbered([removeStep("x")]), catalog);
    if (!left.ok) throw new Error("not applied");
    expect(keys(left.state)).toEqual(["x:sec_x", "y:sec_y"]);
    expect(keys(commit(left.state, [addStep("x")]).state)).toEqual(["y:sec_y"]);
    expect(keys(commit(left.state, [{ type: "add_workflow", workflow: workflow("wf_b", ["x"]) }]).state)).toEqual(["y:sec_y"]);
    expect(keys(commit(left.state, left.inverseOps, () => true).state)).toEqual(["x:sec_x", "y:sec_y"]);
  });

  test("chosen before the id had any step goes to the step added then", () => {
    const early = commit(start(), [bind("z", "sec_z")]).state;
    const all = withEndedStepKeys(early, numbered([addStep("z")]), catalog, { idPrefix: "end", removedEarlier: () => false });
    expect(all.map((op) => op.type)).toEqual(["add_node"]);
  });

  test("does not go to a step of the same id in another workflow", () => {
    const two = commit(start(), [{ type: "add_workflow", workflow: workflow("wf_b", ["x"]) }]).state;
    expect(keys(two)).toEqual(["x:sec_x", "y:sec_y"]);
    expect(keys(commit(two, [removeStep("x")]).state)).toEqual(["y:sec_y"]);
  });

  test("stays when nothing about the step's identity changed, or when the batch binds it", () => {
    const relabel = { type: "update_node", workflowId: "wf_a", nodeId: "x", label: "Another name" };
    expect(keys(commit(start(), [relabel]).state)).toEqual(["x:sec_x", "y:sec_y"]);
    expect(keys(commit(start(), [{ type: "rename_workflow", workflowId: "wf_a", name: "Another" }]).state)).toEqual(["x:sec_x", "y:sec_y"]);
    const again = [
      { type: "remove_workflow", workflowId: "wf_a" },
      { type: "add_workflow", workflow: workflow("wf_a", ["x"]) },
    ];
    expect(keys(commit(start(), again).state)).toEqual(["x:sec_x"]);
    expect(keys(commit(start(), [removeStep("x"), addStep("x", "core.noop"), bind("x", "sec_new")]).state)).toEqual(["x:sec_new", "y:sec_y"]);
    expect(keys(commit(start(), [addStep("z"), bind("z", "sec_z")]).state)).toEqual(["x:sec_x", "y:sec_y", "z:sec_z"]);
    // A key for something that is no step here is left alone.
    expect(keys(commit(start(), [bind("elsewhere", "sec_e"), addStep("z")]).state)).toEqual(["elsewhere:sec_e", "x:sec_x", "y:sec_y"]);
  });

  test("a trigger replaced by one with another id takes its key with it, one that keeps its id does not", () => {
    const hook = (id: string) => ({
      type: "set_workflow_trigger",
      workflowId: "wf_a",
      trigger: { kind: "webhook" },
      step: { id, type: "core.webhook", data: { path: "/x", method: "post" } },
    });
    const bound = commit(start(), [bind("wf_a_start", "sec_sign", "WEBHOOK_SIGNING_SECRET")]).state;
    expect(keys(commit(bound, [hook("wf_a_start")]).state)).toContain("wf_a_start:sec_sign");
    const replaced = commit(bound, [hook("other")]);
    expect(keys(replaced.state)).toEqual(["x:sec_x", "y:sec_y"]);
    expect(keys(commit(replaced.state, replaced.inverseOps).state)).toContain("wf_a_start:sec_sign");
  });
});
