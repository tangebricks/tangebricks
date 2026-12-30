// Story 14.15: the server ends a removed step's key with the step; Undo puts both back.
import { expect, it } from "vitest";
import { applyStudioOps, computeNewChangeInverseOps, createEmptyBlueprintState } from "../src/types.ts";

it("undoing a step's removal binds the key it had", () => {
  const node = { id: "n_call", type: "core.http_request", label: "Call", data: {} };
  const key = { ref: "sec_key", targetKind: "connection" as const, targetId: "n_call", secretName: "apiKey" };
  const base = {
    ...createEmptyBlueprintState("p"),
    workflows: [{ id: "wf", name: "W", trigger: { kind: "manual" as const }, nodes: [node], edges: [] }],
    secretRefs: [key],
  };
  const undo = computeNewChangeInverseOps(base, [{ opId: "r", type: "remove_node", workflowId: "wf", nodeId: "n_call" }]);
  const removed = { ...base, workflows: [{ ...base.workflows[0]!, nodes: [] }], secretRefs: [] };
  const back = applyStudioOps(removed, undo);
  expect(back.workflows[0]?.nodes.map((n) => n.id)).toEqual(["n_call"]);
  expect(back.secretRefs).toEqual([key]);
});
