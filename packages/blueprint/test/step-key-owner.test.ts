// Story 14.15: a saved key belongs to one step of one workflow.
import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import {
  applyOps,
  createEmptyBlueprint,
  exportBlueprintBundle,
  keysKeptByImport,
  parseBlueprintBundle,
  semanticHash,
  stepKey,
  withEndedStepKeys,
  withKeysOfAddedSteps,
} from "../src/index.ts";
import { importedIntegration } from "./support/imported-integration.ts";
import type { BlueprintState, Op } from "../src/index.ts";

const SEND = "int:discord.createMessage";
const node = (id: string, type = SEND) => ({ id, type, data: { channelId: "1", content: "hi" } });
const workflow = (id: string, ids: string[], type = SEND) => ({
  id,
  name: id,
  trigger: "manual" as const,
  nodes: [node(`${id}_start`, "trigger.manual"), ...ids.map((n) => node(n, type))],
  edges: [],
});
const bind = (targetId: string, ref: string, workflowId?: string) => ({
  type: "bind_secret_ref",
  targetKind: "connection",
  targetId,
  secretName: "AUTHORIZATION_BEARER",
  ref,
  ...(workflowId ? { workflowId } : {}),
});
const addStep = (workflowId: string, nodeId: string, type?: string) => ({ type: "add_node", workflowId, node: node(nodeId, type) });
const removeStep = (workflowId: string, nodeId: string) => ({ type: "remove_node", workflowId, nodeId });
const become = (nodeType: string) => ({ type: "update_node", workflowId: "wf_a", nodeId: "send", nodeType });

let n = 0;
function commit(state: BlueprintState, ops: object[]) {
  const numbered = ops.map((op) => ({ opId: `op-${++n}`, ...op })) as unknown as Op[];
  const applied = applyOps(state, withEndedStepKeys(state, numbered, catalog, { idPrefix: `end-${++n}` }), catalog);
  if (!applied.ok) throw new Error(JSON.stringify(applied.errors));
  return applied;
}
const start = () =>
  commit(createEmptyBlueprint("p"), [
    { type: "add_workflow", workflow: workflow("wf_a", ["send"]) },
    { type: "add_workflow", workflow: workflow("wf_b", []) },
    bind("send", "sec_a"),
  ]).state;
const applyExact = (state: BlueprintState, ops: readonly Op[]) => {
  const applied = applyOps(state, ops, catalog);
  if (!applied.ok) throw new Error(JSON.stringify(applied.errors));
  return applied.state;
};
const keyIn = (state: BlueprintState, workflowId: string, id = "send") => {
  const step = state.workflows.find((w) => w.id === workflowId)!.nodes.find((s) => s.id === id)!;
  return stepKey(state, { ...step, workflowId } as never, catalog);
};

describe("a step of another workflow with the same id", () => {
  test("gets no key, and the first step keeps its own", () => {
    const { state } = commit(start(), [addStep("wf_b", "send")]);
    expect([keyIn(state, "wf_a"), keyIn(state, "wf_b")]).toEqual(["sec_a", null]);
  });

  test("a key bound with the step it is added with is for that step", () => {
    const { state } = commit(start(), [addStep("wf_b", "send"), bind("send", "sec_b")]);
    expect([keyIn(state, "wf_a"), keyIn(state, "wf_b")]).toEqual(["sec_a", "sec_b"]);
  });

  test("each step's key can be chosen, and ends with its own step", () => {
    const both = commit(commit(start(), [addStep("wf_b", "send")]).state, [bind("send", "sec_b", "wf_b")]).state;
    expect([keyIn(both, "wf_a"), keyIn(both, "wf_b")]).toEqual(["sec_a", "sec_b"]);
    const one = commit(both, [removeStep("wf_a", "send")]).state;
    expect(one.secretRefs.map((s) => s.ref)).toEqual(["sec_b"]);
    expect(keyIn(one, "wf_b")).toBe("sec_b");
    // The key chosen last counts, also when it names no workflow.
    const again = commit(one, [bind("send", "sec_new")]).state;
    expect(again.secretRefs.map((s) => s.ref)).toEqual(["sec_new"]);
    expect(keyIn(again, "wf_b")).toBe("sec_new");
  });

  test("undoing the added step gives the project back as it was", () => {
    const before = start();
    const added = commit(before, [addStep("wf_b", "send")]);
    expect(semanticHash(commit(added.state, added.inverseOps).state)).toBe(semanticHash(before));
  });

  test("a project whose stored keys name no workflow reads and hashes as before", () => {
    const state = start();
    expect(state.secretRefs).toEqual([{ ref: "sec_a", targetKind: "connection", targetId: "send", secretName: "AUTHORIZATION_BEARER" }]);
    expect(keyIn(state, "wf_a")).toBe("sec_a");
  });

  test("an exported project says whose key it is", () => {
    const { state } = commit(start(), [addStep("wf_b", "send")]);
    const parsed = parseBlueprintBundle(exportBlueprintBundle(state), { catalog });
    expect(parsed.ok && keyIn(parsed.state, "wf_a")).toBe("sec_a");
    expect(parsed.ok && semanticHash(parsed.state)).toBe(semanticHash(state));
  });
});

describe("a key bound without its workflow", () => {
  const shared = () => commit(start(), [addStep("wf_b", "send")]);

  test("before the second step is added is the first step's", () => {
    const { state } = commit(start(), [bind("send", "sec_new"), addStep("wf_b", "send")]);
    expect([keyIn(state, "wf_a"), keyIn(state, "wf_b")]).toEqual(["sec_new", null]);
  });

  test("never takes the key of one of two steps, and one that was ended does not come back", () => {
    const { state } = commit(shared().state, [bind("send", "sec_new")]);
    expect([keyIn(state, "wf_a"), keyIn(state, "wf_b")]).toEqual(["sec_a", null]);
    const { type: _, ref: __, ...slot } = bind("send", "");
    const ended = commit(start(), [{ type: "unbind_secret_ref", ...slot }, addStep("wf_b", "send"), bind("send", "sec_b")]).state;
    expect([keyIn(ended, "wf_a"), keyIn(ended, "wf_b")]).toEqual([null, "sec_b"]);
  });

  test("an older change can be undone after the id was in two workflows", () => {
    const first = commit(commit(createEmptyBlueprint("p"), [{ type: "add_workflow", workflow: workflow("wf_a", ["send"]) }]).state, [bind("send", "sec_a")]);
    const both = commit(first.state, [{ type: "add_workflow", workflow: workflow("wf_b", ["send"]) }]).state;
    expect(commit(both, first.inverseOps).state.secretRefs).toEqual([]);
    const changed = commit(start(), [bind("send", "sec_new")]);
    const later = commit(commit(changed.state, [addStep("wf_b", "send")]).state, [removeStep("wf_b", "send")]).state;
    expect(keyIn(commit(later, changed.inverseOps).state, "wf_a")).toBe("sec_a");
  });

  test("comes back as it was with an undo, and leaves the other step's key alone", () => {
    const both = shared().state;
    const unused = commit(both, [bind("send", "sec_new")]).state;
    const removal = commit(unused, [removeStep("wf_b", "send")]);
    expect(semanticHash(applyExact(removal.state, removal.inverseOps))).toBe(semanticHash(unused));
    // The add is undone while a third workflow has the id.
    const third = commit(both, [{ type: "add_workflow", workflow: workflow("wf_c", ["send"]) }]).state;
    expect(keyIn(commit(third, shared().inverseOps).state, "wf_a")).toBe("sec_a");
  });

  test("undoing the last change leaves the first step's key, and an unused key stays unused", () => {
    const named = commit(shared().state, [removeStep("wf_b", "send")]).state;
    expect(named.secretRefs.map((s) => s.workflowId)).toEqual(["wf_a"]);
    const added = commit(named, [addStep("wf_b", "send"), bind("send", "sec_b")]);
    expect([keyIn(added.state, "wf_a"), keyIn(added.state, "wf_b")]).toEqual(["sec_a", "sec_b"]);
    expect(semanticHash(commit(added.state, added.inverseOps).state)).toBe(semanticHash(named));

    const unused = commit(shared().state, [bind("send", "sec_new")]).state;
    const removal = commit(unused, [removeStep("wf_b", "send")]);
    const all = withEndedStepKeys(removal.state, removal.inverseOps, catalog, { idPrefix: "back", putsBack: () => true });
    expect(semanticHash(applyExact(removal.state, all))).toBe(semanticHash(unused));

    // The same step added anew with a key is no undo: the key is for it.
    const anew = [addStep("wf_b", "send"), bind("send", "sec_b")].map((op, i) => ({ opId: `anew-${i}`, ...op })) as unknown as Op[];
    const state = applyExact(named, withEndedStepKeys(named, anew, catalog, { idPrefix: "anew-end", putsBack: () => true }));
    expect([keyIn(state, "wf_a"), keyIn(state, "wf_b")]).toEqual(["sec_a", "sec_b"]);
  });

  test("is for the step that was there when it was bound", () => {
    const two = commit(start(), [bind("send", "sec_a2"), addStep("wf_b", "send"), bind("send", "sec_b")]).state;
    expect([keyIn(two, "wf_a"), keyIn(two, "wf_b")]).toEqual(["sec_a2", "sec_b"]);
    const again = commit(start(), [removeStep("wf_a", "send"), addStep("wf_a", "send"), bind("send", "sec_a2"), addStep("wf_b", "send")]).state;
    expect([keyIn(again, "wf_a"), keyIn(again, "wf_b")]).toEqual(["sec_a2", null]);
    const gone = commit(start(), [bind("send", "sec_a2"), removeStep("wf_a", "send"), addStep("wf_b", "send")]).state;
    expect(gone.secretRefs).toEqual([]);
  });

  test("in a proposal is for the step added there, also when it is accepted alone", () => {
    const ops = [addStep("wf_b", "send"), bind("send", "sec_b")] as never[];
    const [, alone] = withKeysOfAddedSteps(start(), ops);
    const { state } = commit(start(), [alone!]);
    expect(keyIn(state, "wf_a")).toBe("sec_a");
    const all = commit(start(), withKeysOfAddedSteps(start(), ops)).state;
    expect([keyIn(all, "wf_a"), keyIn(all, "wf_b")]).toEqual(["sec_a", "sec_b"]);
  });
});

describe("a step that becomes something else", () => {
  test("asks for a key again as another app or kind of step, and an undo gives the key back", () => {
    for (const type of ["int:slack.chat_postMessage", "core.http_request"]) {
      const changed = commit(start(), [become(type)]);
      expect(changed.state.secretRefs).toEqual([]);
      expect(keyIn(commit(changed.state, changed.inverseOps).state, "wf_a")).toBe("sec_a");
    }
  });

  test("asks again when the app it belongs to gets another address, and not when only its actions change", () => {
    const api = importedIntegration("petstore");
    const put = (integration: object) => ({ type: "set_integration", app: "petstore", integration });
    const type = `int:petstore.${api.manifest.operations[0]!.operationId}`;
    const state = commit(createEmptyBlueprint("p"), [
      put(api),
      { type: "add_workflow", workflow: workflow("wf_a", ["send"], type) },
      bind("send", "sec_a"),
    ]).state;
    const moved = { ...api, manifest: { ...api.manifest, baseUrl: "https://other.example.com", allowedHosts: ["other.example.com"] } };
    const gone = { type: "set_integration", app: "petstore", integration: null };
    const replaced = (by: object) => commit(state, [removeStep("wf_a", "send"), gone, put(by), { ...addStep("wf_a", "send", type) }]).state;
    expect(keyIn(replaced({ ...api, acknowledgedBy: "u" }), "wf_a")).toBe("sec_a");
    expect(replaced(moved).secretRefs).toEqual([]);
  });

  test("keeps the key as another action of the same app, or when the change chooses one", () => {
    expect(keyIn(commit(start(), [become("int:discord.deleteMessage")]).state, "wf_a")).toBe("sec_a");
    expect(keyIn(commit(start(), [become("int:slack.chat_postMessage"), bind("send", "sec_s")]).state, "wf_a")).toBe("sec_s");
  });
});

describe("the keys of an imported project", () => {
  const kept = (target: BlueprintState, current: BlueprintState, saved = ["sec_a", "sec_other"]) =>
    keysKeptByImport(target, current, new Set(saved)).map((s) => `${s.workflowId ?? ""}/${s.targetId}:${s.ref}`);
  const file = (ops: object[]) => commit(createEmptyBlueprint("p"), ops).state;

  test("are those the same step has here already", () => {
    expect(kept(start(), start())).toEqual(["/send:sec_a"]);
    const shared = file([
      { type: "add_workflow", workflow: workflow("wf_a", ["send"]) },
      { type: "add_workflow", workflow: workflow("wf_b", ["send"]) },
    ]);
    expect(kept({ ...shared, secretRefs: start().secretRefs }, start())).toEqual(["wf_a/send:sec_a"]);
  });

  test("are those of the step in an older file, from before another workflow had the id", () => {
    expect(kept(start(), commit(start(), [addStep("wf_b", "send")]).state)).toEqual(["/send:sec_a"]);
  });

  test("are none for a new project, a step the file brings, another key, another kind of step, or no step", () => {
    const secretRefs = start().secretRefs;
    expect(kept(start(), createEmptyBlueprint("p"))).toEqual([]);
    expect(kept({ ...start(), secretRefs: [{ ...secretRefs[0]!, ref: "sec_other" }] }, start())).toEqual([]);
    expect(kept({ ...file([{ type: "add_workflow", workflow: workflow("wf_c", ["send"]) }]), secretRefs }, start())).toEqual([]);
    expect(kept({ ...file([{ type: "add_workflow", workflow: workflow("wf_a", ["send"], "core.http_request") }]), secretRefs }, start())).toEqual([]);
    expect(kept({ ...createEmptyBlueprint("p"), secretRefs }, start())).toEqual([]);
  });

  test("name a key that is still to be saved, unless the step is not there", () => {
    const empty = createEmptyBlueprint("p");
    expect(kept(start(), empty, [])).toEqual(["/send:sec_a"]);
    expect(kept({ ...empty, secretRefs: start().secretRefs }, empty, [])).toEqual([]);
  });
});
