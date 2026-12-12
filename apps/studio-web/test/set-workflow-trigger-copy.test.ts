// Story 9.5: a trigger change in plain words (the Inbox row, the change line), the events 'Choose a trigger' offers
// (only those turned-on bricks declare) and the trigger tag of a workflow whose event step names no kind.
import { describe, expect, it } from "vitest";
import { describeChange } from "../src/copy/changes.ts";
import { changeRows } from "../src/pages/inbox/changes.ts";
import { triggerEventChoices, workflowTriggerKind } from "../src/pages/workflows/step-face.ts";
import { DEFAULT_CATALOG, getPaletteCatalogItems, isTriggerNodeType } from "../src/types.ts";
import type { ProposalRecord } from "../src/types.ts";

const op = {
  opId: "st-1",
  type: "set_workflow_trigger" as const,
  workflowId: "wf_orders",
  trigger: { kind: "event" as const, event: "dynamic-entities.record_created" },
  step: { id: "t", type: "dynamic-entities.record_created", data: {} },
};

const proposal = {
  proposalId: "prop_1",
  ops: [op],
  proposedState: { workflows: [{ id: "wf_orders", name: "Orders", trigger: op.trigger, nodes: [], edges: [] }] },
} as unknown as ProposalRecord;

describe("set_workflow_trigger copy (story 9.5)", () => {
  it("the Inbox row shows the trigger before (the project now) and after", () => {
    const [row] = changeRows(proposal, { workflows: [{ id: "wf_orders", name: "Orders", trigger: { kind: "webhook" }, nodes: [], edges: [] }] });
    expect(row).toMatchObject({ kind: "changed", type: "Trigger", name: "Set", before: "Webhook trigger", after: "Event trigger" });
    expect(changeRows(proposal)[0]).not.toHaveProperty("before");
  });

  it("the change line names the workflow and the trigger", () => {
    expect(describeChange(op, { workflow: () => "Orders" })).toBe("Start Orders with an event trigger");
    expect(describeChange({ ...op, trigger: { kind: "schedule" } })).toBe("Start a workflow with a schedule trigger");
  });

  it("the undo of a workflow's first trigger reads as removing it", () => {
    const remove = { ...op, trigger: null, step: null, restore: true as const };
    expect(describeChange(remove, { workflow: () => "Orders" })).toBe("Remove the trigger of Orders");
    const [row] = changeRows({ ...proposal, ops: [remove] } as unknown as ProposalRecord, {
      workflows: [{ id: "wf_orders", name: "Orders", trigger: { kind: "webhook" }, nodes: [], edges: [] }],
    });
    expect(row).toMatchObject({ kind: "removed", type: "Trigger", name: "Remove", before: "Webhook trigger" });
  });

  it("Studio's trigger step is the blueprint's: a step from an API that has left the project still counts", () => {
    expect(isTriggerNodeType("int:gone.trigger.order_paid")).toBe(true);
    expect(isTriggerNodeType("trigger.queue")).toBe(true);
    expect(isTriggerNodeType("core.brick_event")).toBe(true);
    expect(isTriggerNodeType("dynamic-entities.record_created")).toBe(true);
    expect(isTriggerNodeType("core.noop")).toBe(false);
  });

  it("events are the trigger steps of turned-on bricks other than webhooks; core.brick_event is not one", () => {
    const off = triggerEventChoices(getPaletteCatalogItems(DEFAULT_CATALOG, []));
    expect(off).toEqual([]);
    const on = triggerEventChoices(getPaletteCatalogItems(DEFAULT_CATALOG, ["dynamic-entities", "webhook-gateway"]));
    expect(on.map((e) => e.type)).toEqual(["dynamic-entities.record_created"]);
    expect(on[0]?.brick).toBeTruthy();
  });

  it("a brick event step whose type names no kind shows the event record's kind", () => {
    const isTrigger = (type: string) => type.startsWith("trigger.") || type === "acme.order_paid";
    const wf = { trigger: { kind: "event" as const, event: "acme.order_paid" }, nodes: [{ id: "t", type: "acme.order_paid", data: {} }] };
    expect(workflowTriggerKind(wf, isTrigger)).toBe("event");
    expect(workflowTriggerKind({ ...wf, trigger: { kind: "manual" as const } }, isTrigger)).toBe("trigger");
    expect(workflowTriggerKind({ trigger: { kind: "queue" as const }, nodes: [{ id: "q", type: "trigger.queue", data: {} }] }, isTrigger)).toBe("queue");
  });
});
