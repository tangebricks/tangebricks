// Story 9.5 (R2; AD-S2, AD-11): how a workflow starts is one op with an inverse. set_workflow_trigger sets the trigger
// record and the trigger step together: it replaces the trigger step in place (edges and position follow it) or adds
// one, and its inverse puts the old record and step back exactly.
import { describe, expect, test } from "vitest";
import { catalog } from "../../assembler/catalog.generated.ts";
import {
  applyOp,
  applyOps,
  classifyApplyRisk,
  classifyProposalRisk,
  collectOpTargets,
  createEmptyBlueprint,
  normalizeBlueprintState,
  semanticHash,
  summarizeProposalOps,
} from "../src/index.ts";
import type { BlueprintState, Op } from "../src/index.ts";

function seeded(): BlueprintState {
  const res = applyOps(
    createEmptyBlueprint("trigger-flow"),
    [
      { opId: "b1", type: "enable_brick", brickId: "dynamic-entities" },
      {
        opId: "w1",
        type: "add_workflow",
        workflow: {
          id: "wf-intake",
          name: "Intake",
          trigger: { kind: "webhook", path: "/hooks/in" },
          nodes: [
            { id: "t1", type: "core.webhook", label: "Payment received", data: { method: "post" }, position: { x: 10, y: 20 } },
            { id: "p1", type: "core.noop", label: "Carry on", data: {} },
          ],
          edges: [{ id: "e1", source: "t1", target: "p1", sourceHandle: "out", targetHandle: "in" }],
        },
      },
      { opId: "w2", type: "add_workflow", workflow: { id: "wf-new", name: "New", trigger: { kind: "manual" }, nodes: [], edges: [] } },
    ],
    catalog,
  );
  if (!res.ok) throw new Error(JSON.stringify(res.errors));
  return res.state;
}

// A mapped type (not the Op interface), so it also passes where a plain record is taken (the risk classifiers).
type SetTrigger = { [K in keyof Extract<Op, { type: "set_workflow_trigger" }>]: Extract<Op, { type: "set_workflow_trigger" }>[K] };
const set = (over: Partial<SetTrigger> = {}): SetTrigger => ({
  opId: "st-1",
  type: "set_workflow_trigger",
  workflowId: "wf-new",
  trigger: { kind: "webhook" },
  step: { id: "trigger", type: "core.webhook", label: "Webhook Trigger", data: { method: "post" }, position: { x: 48, y: 48 } },
  ...over,
});

function roundTrip(before: BlueprintState, op: SetTrigger) {
  const res = applyOp(before, op, catalog);
  if (!res.ok) throw new Error(JSON.stringify(res.errors));
  const back = applyOps(res.state, res.inverseOps, catalog);
  if (!back.ok) throw new Error(JSON.stringify(back.errors));
  expect(semanticHash(back.state)).toBe(semanticHash(before));
  expect(back.state).toEqual(before);
  return res;
}

describe("set_workflow_trigger (story 9.5)", () => {
  test("on an empty workflow: sets the record and adds the step; the inverse removes it and restores the record", () => {
    const before = seeded();
    const res = roundTrip(before, set());
    const wf = res.state.workflows.find((w) => w.id === "wf-new")!;
    expect(wf.trigger).toEqual({ kind: "webhook" });
    expect(wf.nodes).toEqual([{ id: "trigger", type: "core.webhook", label: "Webhook Trigger", data: { method: "post" }, position: { x: 48, y: 48 } }]);
    expect(res.inverseOps).toEqual([
      { opId: "st-1:inv", type: "set_workflow_trigger", workflowId: "wf-new", trigger: { kind: "manual" }, step: null, restore: true },
    ]);
    // The other workflow is untouched.
    expect(res.state.workflows.find((w) => w.id === "wf-intake")).toEqual(before.workflows.find((w) => w.id === "wf-intake"));
  });

  test("changing a wired trigger replaces the step in place: id, position and edges stay; the inverse puts it back", () => {
    const before = seeded();
    const res = roundTrip(
      before,
      set({
        workflowId: "wf-intake",
        trigger: { kind: "schedule" },
        step: { id: "t1", type: "core.schedule", label: "Every hour", data: { intervalMinutes: 60 } },
      }),
    );
    const wf = res.state.workflows.find((w) => w.id === "wf-intake")!;
    expect(wf.trigger).toEqual({ kind: "schedule" });
    expect(wf.nodes.find((n) => n.id === "t1")).toEqual({
      id: "t1",
      type: "core.schedule",
      label: "Every hour",
      data: { intervalMinutes: 60 },
      position: { x: 10, y: 20 },
    });
    expect(wf.edges).toEqual(before.workflows.find((w) => w.id === "wf-intake")!.edges);
    expect(res.inverseOps[0]).toMatchObject({
      type: "set_workflow_trigger",
      trigger: { kind: "webhook", path: "/hooks/in" },
      step: { id: "t1", type: "core.webhook" },
      restore: true,
    });
  });

  test("a new step id takes the old step's edges; the inverse moves them back", () => {
    const before = seeded();
    const res = roundTrip(before, set({ workflowId: "wf-intake", trigger: { kind: "manual" }, step: { id: "start", type: "trigger.manual", data: {} } }));
    const wf = res.state.workflows.find((w) => w.id === "wf-intake")!;
    expect(wf.nodes.map((n) => n.id)).toEqual(["p1", "start"]);
    expect(wf.edges).toEqual([{ id: "e1", source: "start", target: "p1", sourceHandle: "out", targetHandle: "in" }]);
  });

  test("an event trigger is a brick's declared trigger step; a queue trigger is trigger.queue", () => {
    const before = seeded();
    const event = roundTrip(
      before,
      set({
        trigger: { kind: "event", event: "dynamic-entities.record_created" },
        step: { id: "trigger", type: "dynamic-entities.record_created", label: "Entity Record Created", data: {} },
      }),
    );
    expect(event.state.workflows.find((w) => w.id === "wf-new")?.trigger).toEqual({ kind: "event", event: "dynamic-entities.record_created" });
    const queue = roundTrip(before, set({ trigger: { kind: "queue" }, step: { id: "trigger", type: "trigger.queue", label: "Queue trigger", data: {} } }));
    expect(queue.state.workflows.find((w) => w.id === "wf-new")?.nodes[0]?.type).toBe("trigger.queue");
  });

  test("refuses a step that is not a trigger, an unknown workflow, a clashing id and removing a connected trigger step", () => {
    const state = seeded();
    const notTrigger = applyOp(state, set({ step: { id: "trigger", type: "transform.pick", data: { path: "a" } } }), catalog);
    expect(notTrigger.ok).toBe(false);
    if (!notTrigger.ok) expect(notTrigger.errors[0]).toMatchObject({ code: "INVALID_TRIGGER_STEP", path: "workflows.wf-new.nodes.trigger" });

    const unknown = applyOp(state, set({ workflowId: "wf-nope" }), catalog);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.errors[0]).toMatchObject({ code: "UNKNOWN_WORKFLOW", path: "workflows.wf-nope" });

    const clash = applyOp(state, set({ workflowId: "wf-intake", step: { id: "p1", type: "core.webhook", data: {} } }), catalog);
    expect(clash.ok).toBe(false);
    if (!clash.ok) expect(clash.errors[0]?.code).toBe("duplicate_node");

    const connected = applyOp(state, set({ workflowId: "wf-intake", trigger: null, step: null, restore: true }), catalog);
    expect(connected.ok).toBe(false);
    if (!connected.ok) expect(connected.errors[0]).toMatchObject({ code: "TRIGGER_STEP_CONNECTED", path: "workflows.wf-intake.nodes.t1" });

    const badKind = applyOp(state, { ...set(), trigger: { kind: "sometimes" } }, catalog);
    expect(badKind.ok).toBe(false);
    if (!badKind.ok) expect(badKind.errors[0]?.code).toBe("INVALID_OP");
  });

  test("a workflow without a record gets one, and the inverse clears it again", () => {
    const base = applyOps(
      createEmptyBlueprint("x"),
      [{ opId: "w", type: "add_workflow", workflow: { id: "wf-bare", name: "Bare", nodes: [], edges: [] } }],
      catalog,
    );
    if (!base.ok) throw new Error(JSON.stringify(base.errors));
    const res = roundTrip(base.state, set({ workflowId: "wf-bare" }));
    expect(res.inverseOps[0]).toMatchObject({ trigger: null, step: null });
  });

  test("collides with another trigger change and with an edit of the trigger step, not with other steps", () => {
    const state = seeded();
    const keys = collectOpTargets(
      set({ workflowId: "wf-intake", trigger: { kind: "schedule" }, step: { id: "t1", type: "core.schedule", data: {} } }),
      state,
      state,
    );
    expect([...keys].sort()).toEqual([
      "workflow:wf-intake:edge:e1",
      "workflow:wf-intake:node:t1",
      "workflow:wf-intake:port:p1:in:in",
      "workflow:wf-intake:port:t1:out:out",
      "workflow:wf-intake:trigger",
    ]);
    // A new step id still names the old trigger step and its wiring: an edit of t1 or a new wire from it conflicts.
    const renamed = collectOpTargets(
      set({ workflowId: "wf-intake", trigger: { kind: "manual" }, step: { id: "start", type: "trigger.manual", data: {} } }),
      state,
      state,
    );
    expect(renamed).toContain("workflow:wf-intake:node:t1");
    const wire = collectOpTargets(
      { opId: "c", type: "connect_edges", workflowId: "wf-intake", edges: [{ id: "e9", source: "t1", target: "p1", sourceHandle: "out", targetHandle: "in" }] },
      state,
      state,
    );
    expect(wire.some((k) => renamed.includes(k))).toBe(true);
    const stepEdit = collectOpTargets({ opId: "u", type: "update_node", workflowId: "wf-intake", nodeId: "t1", label: "x" }, state, state);
    expect(stepEdit.some((k) => keys.includes(k))).toBe(true);
    const other = collectOpTargets({ opId: "u", type: "update_node", workflowId: "wf-intake", nodeId: "p1", label: "x" }, state, state);
    expect(other.some((k) => keys.includes(k))).toBe(false);
  });

  test("is preview-safe on a plain workflow and summarised in plain words", () => {
    const state = seeded();
    expect(classifyApplyRisk([set()], { currentState: state }).risky).toBe(false);
    expect(summarizeProposalOps([set()], state)).toBe("Set the trigger of New to webhook");
    expect(summarizeProposalOps([set()])).toBe("Set the trigger of wf-new to webhook");
    // The undo of a workflow's first trigger clears it, and says so.
    expect(summarizeProposalOps([set({ trigger: null, step: null, restore: true })], state)).toBe("Remove the trigger of New");
  });

  test("without restore, the trigger and the step are both required and must agree", () => {
    const state = seeded();
    for (const op of [set({ trigger: null }), set({ step: null })]) {
      const res = applyOp(state, op, catalog);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors[0]?.code).toBe("INVALID_TRIGGER");
    }
    const wrongKind = applyOp(state, set({ trigger: { kind: "schedule" } }), catalog);
    expect(wrongKind.ok).toBe(false);
    if (!wrongKind.ok) expect(wrongKind.errors[0]?.code).toBe("TRIGGER_KIND_MISMATCH");
    const wrongEvent = applyOp(
      state,
      set({ trigger: { kind: "event", event: "something.else" }, step: { id: "trigger", type: "dynamic-entities.record_created", data: {} } }),
      catalog,
    );
    expect(wrongEvent.ok).toBe(false);
    if (!wrongEvent.ok) expect(wrongEvent.errors[0]?.code).toBe("TRIGGER_KIND_MISMATCH");
  });

  test("restore still puts back only a trigger step: a money step or any other step is refused", () => {
    const state = seeded();
    for (const type of ["credit-wallet.debit", "core.noop"]) {
      const res = applyOp(state, set({ restore: true, step: { id: "trigger", type, data: {} } }), catalog);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors[0]?.code).toBe("INVALID_TRIGGER_STEP");
    }
    // And the gate calls a money step a money change whatever the workflow holds now.
    const money = set({ restore: true, step: { id: "trigger", type: "credit-wallet.debit", data: {} } });
    const risk = classifyApplyRisk([money], { currentState: state });
    expect(risk.risky).toBe(true);
    expect(risk.reasons).toEqual(["money setting: set_workflow_trigger:credit-wallet.debit"]);
  });

  test("a trigger step whose API has left the registry is still the trigger step: it is replaced, not joined", () => {
    const state: BlueprintState = {
      ...seeded(),
      workflows: [
        {
          id: "wf-api",
          name: "Api",
          trigger: { kind: "webhook" },
          nodes: [
            { id: "t", type: "int:acme.trigger.order_paid", data: {} },
            { id: "n", type: "core.noop", data: {} },
          ],
          edges: [{ id: "e", source: "t", target: "n", sourceHandle: "out", targetHandle: "in" }],
        },
      ],
    };
    const res = applyOp(state, set({ workflowId: "wf-api", trigger: { kind: "manual" }, step: { id: "t", type: "trigger.manual", data: {} } }), catalog);
    if (!res.ok) throw new Error(JSON.stringify(res.errors));
    const wf = res.state.workflows[0]!;
    expect(wf.nodes.map((n) => n.type).sort()).toEqual(["core.noop", "trigger.manual"]);
    expect(wf.edges).toEqual(state.workflows[0]!.edges);
    expect(res.inverseOps[0]).toMatchObject({ step: { id: "t", type: "int:acme.trigger.order_paid" }, restore: true });
    // The inverse puts the old step back although its type is no longer registered.
    const back = applyOps(res.state, res.inverseOps, catalog);
    if (!back.ok) throw new Error(JSON.stringify(back.errors));
    expect(back.state.workflows[0]).toEqual(normalizeBlueprintState(state).workflows[0]);
  });

  test("changing the trigger of a workflow that moves money needs a proposal", () => {
    const withMoney = applyOps(
      createEmptyBlueprint("trigger-money"),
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
    const op = set({ workflowId: "wf-topup", step: { id: "t", type: "core.webhook", data: {} } });
    const risk = classifyApplyRisk([op], { currentState: withMoney.state });
    expect(risk.risky).toBe(true);
    expect(risk.reasons).toEqual(["money setting: set_workflow_trigger:wf-topup (holds a money node)"]);
    expect(classifyProposalRisk([op], { currentState: withMoney.state }).reasons).toContain(
      "Changes when a workflow that moves money starts: Top up → webhook",
    );
  });
});
