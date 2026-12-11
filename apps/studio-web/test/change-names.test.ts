// Story 13.3 (audit P1-6): change descriptions name workflows and steps, never their ids. The names come from the
// project's workflows, else from the names the timeline's own ops carried (a removed workflow or step still reads by
// name); without a name the words are "a workflow" and "a step".
import { describe, expect, it } from "vitest";
import type { Op } from "@tangebricks/blueprint";
import { changeNames, timelineChangeNames } from "../src/copy/change-names.ts";
import { describeChange } from "../src/copy/changes.ts";
import { changeTitle, timelineRow } from "../src/pages/_shared/history-items.ts";
import { activityRow } from "../src/pages/_shared/overview-state.ts";

const workflows = [{ id: "wf_orders", name: "Order intake", nodes: [{ id: "n_mail", label: "Send receipt" }] }];
const op = (o: Record<string, unknown>) => ({ opId: "x", ...o }) as unknown as Op;

const ops: Op[] = [
  op({ type: "remove_workflow", workflowId: "wf_orders" }),
  op({ type: "set_workflow_trigger", workflowId: "wf_orders", trigger: { kind: "webhook" }, step: { id: "t", type: "core.webhook" } }),
  op({ type: "add_node", workflowId: "wf_orders", node: { id: "n_new", type: "core.noop" } }),
  op({ type: "update_node", workflowId: "wf_orders", nodeId: "n_mail" }),
  op({ type: "remove_node", workflowId: "wf_orders", nodeId: "n_mail" }),
  op({ type: "connect_edges", workflowId: "wf_orders", edges: [{}] }),
  op({ type: "disconnect_edge", workflowId: "wf_orders", edgeId: "e1" }),
  op({ type: "rename_workflow", workflowId: "wf_orders", name: "Orders" }),
];

describe("change descriptions name workflows and steps (story 13.3)", () => {
  it("with names, every workflow and step op reads by name", () => {
    const names = changeNames(workflows);
    expect(ops.map((o) => describeChange(o, names))).toEqual([
      "Remove the Order intake workflow",
      "Start Order intake with a webhook trigger",
      "Add a step to Order intake",
      "Change the step Send receipt in Order intake",
      "Remove the step Send receipt from Order intake",
      "Add 1 connection between steps in Order intake",
      "Remove a connection between steps in Order intake",
      "Rename Order intake to Orders",
    ]);
  });

  it("without names, no description shows an id", () => {
    for (const o of ops) {
      const text = describeChange(o);
      expect(text).not.toMatch(/wf_orders|n_mail|n_new/);
    }
    expect(describeChange(ops[3]!)).toBe("Change a step in a workflow");
  });

  it("names a removed workflow and step from the timeline's own ops, oldest first", () => {
    const entries = [
      { kind: "change", ops: [op({ type: "remove_workflow", workflowId: "wf_gone" })] },
      { kind: "change", ops: [op({ type: "add_node", workflowId: "wf_gone", node: { id: "n_x", type: "core.noop", label: "Tidy up" } })] },
      { kind: "change", ops: [op({ type: "rename_workflow", workflowId: "wf_gone", name: "Cleanup" })] },
      { kind: "change", ops: [op({ type: "add_workflow", workflow: { id: "wf_gone", name: "Old cleanup", nodes: [], edges: [] } })] },
    ];
    const names = timelineChangeNames([], entries);
    expect(names.workflow?.("wf_gone")).toBe("Cleanup");
    expect(describeChange(op({ type: "remove_node", workflowId: "wf_gone", nodeId: "n_x" }), names)).toBe("Remove the step Tidy up from Cleanup");
  });

  it("History and Overview rows use the names", () => {
    const change = {
      kind: "change" as const,
      id: "rev:4",
      revision: 4,
      at: "2026-12-11T10:00:00.000Z",
      summary: "",
      ops: [ops[4]!],
      actor: { type: "human", id: "usr_1" },
      authorKey: "human:usr_1",
    };
    const names = changeNames(workflows);
    expect(changeTitle(change, names)).toBe("Remove the step Send receipt from Order intake");
    expect(timelineRow(change as never, "usr_1", Date.parse(change.at), undefined, names).title).toBe("Remove the step Send receipt from Order intake");
    expect(activityRow(change as never, "usr_1", Date.parse(change.at), undefined, names).title).toBe("Remove the step Send receipt from Order intake");
  });
});
