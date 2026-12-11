// Story 9.4 review: a workflow rename names the old name where it is known: the Inbox change row (from the project as it
// is now) and the plain change line (from names the caller passes).
import { describe, expect, it } from "vitest";
import { describeChange } from "../src/copy/changes.ts";
import { changeRows } from "../src/pages/inbox/changes.ts";
import type { ProposalRecord } from "../src/types.ts";

const op = { opId: "rn-1", type: "rename_workflow" as const, workflowId: "wf_orders", name: "Order intake" };

const proposal = {
  proposalId: "prop_1",
  ops: [op],
  proposedState: { workflows: [{ id: "wf_orders", name: "Order intake", nodes: [], edges: [] }] },
} as unknown as ProposalRecord;

describe("rename_workflow copy (story 9.4 review)", () => {
  it("the Inbox row shows the old name from the project as it is now", () => {
    const [row] = changeRows(proposal, { workflows: [{ id: "wf_orders", name: "Orders", nodes: [], edges: [] }] });
    expect(row).toMatchObject({ kind: "changed", type: "Workflow", name: "Rename", before: "Orders", after: "Order intake" });
  });

  it("without the project, or once accepted, the row has no before", () => {
    expect(changeRows(proposal)[0]).not.toHaveProperty("before");
    expect(changeRows(proposal, { workflows: [{ id: "wf_orders", name: "Order intake" }] })[0]).not.toHaveProperty("before");
  });

  it("the change line reads 'Rename <old> to <new>' when the old name is known", () => {
    expect(describeChange(op, { workflow: (id) => (id === "wf_orders" ? "Orders" : undefined) })).toBe("Rename Orders to Order intake");
    expect(describeChange(op)).toBe("Rename a workflow to Order intake");
  });
});
