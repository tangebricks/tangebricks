// Story 9.4 (R10; AD-S2, AD-11): renaming a workflow is one op with an inverse. The id is kept, so steps, edges, the
// trigger and the layout stay attached; the name is trimmed and checked; an unknown workflow is refused.
import { describe, expect, test } from "vitest";
import { catalog } from "../../assembler/catalog.generated.ts";
import { toyRegistry } from "@tangebricks/sdk";
import {
  applyOp,
  applyOps,
  classifyApplyRisk,
  classifyProposalRisk,
  collectOpTargets,
  createEmptyBlueprint,
  semanticHash,
  summarizeProposalOps,
} from "../src/index.ts";
import type { BlueprintState } from "../src/index.ts";

function seeded(): BlueprintState {
  const base = createEmptyBlueprint("rename-flow");
  const res = applyOps(
    base,
    [
      {
        opId: "seed-wf",
        type: "add_workflow",
        workflow: {
          id: "wf-billing",
          name: "Billing",
          trigger: { kind: "webhook", path: "/hooks/pay" },
          nodes: [
            { id: "t1", type: "trigger.manual", label: "Start", data: {} },
            { id: "p1", type: "transform.pick", label: "Pick amount", data: { path: "amount" } },
          ],
          edges: [{ id: "e1", source: "t1", target: "p1", sourceHandle: "out", targetHandle: "in" }],
        },
      },
      { opId: "seed-wf2", type: "add_workflow", workflow: { id: "wf-digest", name: "Digest", nodes: [], edges: [] } },
      { opId: "seed-layout", type: "set_metadata", metadata: { layout: { p1: { x: 40, y: 120 } } } },
    ],
    catalog,
    toyRegistry,
  );
  if (!res.ok) throw new Error(JSON.stringify(res.errors));
  return res.state;
}

// A type alias (not the Op interface), so it also passes where a plain record is taken (the risk classifiers).
type RenameOp = { opId: string; type: "rename_workflow"; workflowId: string; name: string };
const rename = (name: string, workflowId = "wf-billing"): RenameOp => ({ opId: "rn-1", type: "rename_workflow", workflowId, name });

describe("rename_workflow (story 9.4)", () => {
  test("renames in place, keeping the id, steps, edges, trigger and layout; the inverse renames it back", () => {
    const before = seeded();
    const res = applyOp(before, rename("  Billing top-up  "), catalog, toyRegistry);
    if (!res.ok) throw new Error(JSON.stringify(res.errors));

    const wf = res.state.workflows.find((w) => w.id === "wf-billing")!;
    const old = before.workflows.find((w) => w.id === "wf-billing")!;
    expect(wf.name).toBe("Billing top-up");
    expect({ ...wf, name: old.name }).toEqual(old);
    expect(res.state.metadata?.layout).toEqual(before.metadata?.layout);
    expect(res.state.workflows.find((w) => w.id === "wf-digest")).toEqual(before.workflows.find((w) => w.id === "wf-digest"));

    // One inverse op, itself a rename that restores the old name exactly: undo is a single step.
    expect(res.inverseOps).toEqual([{ opId: "rn-1:inv", type: "rename_workflow", workflowId: "wf-billing", name: "Billing", restore: true }]);
    const back = applyOps(res.state, res.inverseOps, catalog, toyRegistry);
    if (!back.ok) throw new Error(JSON.stringify(back.errors));
    expect(semanticHash(back.state)).toBe(semanticHash(before));
    expect(back.state).toEqual(before);
  });

  test("refuses an empty or whitespace-only name with INVALID_WORKFLOW_NAME", () => {
    for (const name of ["", "   ", "\t\n"]) {
      const res = applyOp(seeded(), rename(name), catalog, toyRegistry);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errors[0]).toMatchObject({ code: "INVALID_WORKFLOW_NAME", path: "workflows.wf-billing.name" });
        expect(res.errors[0]?.suggestedFix).toBeTruthy();
      }
    }
  });

  test("refuses a name over 120 characters, an unknown workflow and extra keys", () => {
    const long = applyOp(seeded(), rename("x".repeat(121)), catalog, toyRegistry);
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.errors[0]?.code).toBe("INVALID_OP");
    expect(applyOp(seeded(), rename("x".repeat(120)), catalog, toyRegistry).ok).toBe(true);

    const unknown = applyOp(seeded(), rename("Anything", "wf-nope"), catalog, toyRegistry);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.errors[0]).toMatchObject({ code: "UNKNOWN_WORKFLOW", path: "workflows.wf-nope" });

    const extra = applyOp(seeded(), { ...rename("Ok"), id: "wf-other" }, catalog, toyRegistry);
    expect(extra.ok).toBe(false);
  });

  test("allows a name another workflow has: names are not keys in the schema (add_workflow allows them too)", () => {
    const res = applyOp(seeded(), rename("Digest"), catalog, toyRegistry);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.state.workflows.filter((w) => w.name === "Digest")).toHaveLength(2);
  });

  test("an unchanged name is a no-op whose inverse is the same rename", () => {
    const before = seeded();
    const res = applyOp(before, rename("Billing"), catalog, toyRegistry);
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    expect(semanticHash(res.state)).toBe(semanticHash(before));
    expect(res.inverseOps).toEqual([{ opId: "rn-1:inv", type: "rename_workflow", workflowId: "wf-billing", name: "Billing", restore: true }]);
  });

  test("collides with another rename or a remove of the same workflow, not with a step edit", () => {
    const state = seeded();
    const renameKeys = collectOpTargets(rename("New"), state, state);
    expect(renameKeys).toEqual(["workflow:wf-billing"]);
    const removeKeys = collectOpTargets({ opId: "rm", type: "remove_workflow", workflowId: "wf-billing" }, state, state);
    expect(removeKeys).toContain("workflow:wf-billing");
    const stepKeys = collectOpTargets({ opId: "up", type: "update_node", workflowId: "wf-billing", nodeId: "p1", label: "x" }, state, state);
    expect(stepKeys.some((k) => renameKeys.includes(k))).toBe(false);
  });

  test("renaming a plain workflow is preview-safe for an agent and summarised with its old name", () => {
    const state = seeded();
    expect(classifyApplyRisk([rename("Billing top-up")], { currentState: state }).risky).toBe(false);
    expect(summarizeProposalOps([rename("Billing top-up")], state)).toBe("Rename workflow Billing to Billing top-up");
    expect(summarizeProposalOps([rename("Billing top-up")])).toBe("Rename workflow wf-billing to Billing top-up");
  });

  test("renaming a workflow that moves money needs a proposal, with the old and new names in the reason", () => {
    const base = seeded();
    const withMoney = applyOps(
      createEmptyBlueprint("rename-money"),
      [
        { opId: "m1", type: "enable_brick", brickId: "multi-workspace" },
        { opId: "m2", type: "enable_brick", brickId: "credit-wallet" },
        {
          opId: "m3",
          type: "add_workflow",
          workflow: {
            id: "wf-topup",
            name: "Top up",
            nodes: [
              { id: "t", type: "trigger.manual", data: {} },
              { id: "d", type: "credit-wallet.credit", data: {} },
            ],
            edges: [{ id: "e", source: "t", target: "d", sourceHandle: "out", targetHandle: "in" }],
          },
        },
      ],
      catalog,
    );
    if (!withMoney.ok) throw new Error(JSON.stringify(withMoney.errors));
    const op = rename("Wallet top-up", "wf-topup");
    const risk = classifyApplyRisk([op], { currentState: withMoney.state });
    expect(risk.risky).toBe(true);
    expect(risk.reasons).toEqual(["money setting: rename_workflow:wf-topup (holds a money node)"]);
    expect(classifyProposalRisk([op], { currentState: withMoney.state }).reasons).toContain("Renames a workflow that moves money: Top up → Wallet top-up");
    // The plain workflow next to it still applies directly.
    expect(classifyApplyRisk([rename("Other")], { currentState: base }).risky).toBe(false);
  });

  test("add_workflow trims a name and refuses an empty or whitespace-only one", () => {
    const empty = applyOp(
      createEmptyBlueprint("x"),
      { opId: "a", type: "add_workflow", workflow: { id: "wf-x", name: "   ", nodes: [], edges: [] } },
      catalog,
      toyRegistry,
    );
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.errors[0]).toMatchObject({ code: "INVALID_WORKFLOW_NAME", path: "workflows.wf-x.name" });
    const trimmed = applyOp(
      createEmptyBlueprint("x"),
      { opId: "a", type: "add_workflow", workflow: { id: "wf-x", name: "  Intake  ", nodes: [], edges: [] } },
      catalog,
      toyRegistry,
    );
    expect(trimmed.ok && trimmed.state.workflows[0]?.name).toBe("Intake");
  });

  test("a legacy whitespace-only name still undoes exactly, after a rename and after a remove", () => {
    const legacy = seeded();
    legacy.workflows = legacy.workflows.map((w) => (w.id === "wf-billing" ? { ...w, name: "   " } : w));

    const renamed = applyOp(legacy, rename("Billing"), catalog, toyRegistry);
    if (!renamed.ok) throw new Error(JSON.stringify(renamed.errors));
    const back = applyOps(renamed.state, renamed.inverseOps, catalog, toyRegistry);
    if (!back.ok) throw new Error(JSON.stringify(back.errors));
    expect(back.state.workflows.find((w) => w.id === "wf-billing")?.name).toBe("   ");
    expect(semanticHash(back.state)).toBe(semanticHash(legacy));

    const removed = applyOp(legacy, { opId: "rm", type: "remove_workflow", workflowId: "wf-billing" }, catalog, toyRegistry);
    if (!removed.ok) throw new Error(JSON.stringify(removed.errors));
    const restored = applyOps(removed.state, removed.inverseOps, catalog, toyRegistry);
    if (!restored.ok) throw new Error(JSON.stringify(restored.errors));
    expect(restored.state.workflows.find((w) => w.id === "wf-billing")?.name).toBe("   ");
  });
});
