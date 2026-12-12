// Story 9.1: what a step card shows (the kind line, the summary, the ports and branch labels) and the canvas bar's
// trigger tag, worked out from the step, its ports and its palette item.
import { GitForkIcon, LightningIcon, PlugsConnectedIcon, WebhooksLogoIcon } from "@phosphor-icons/react";
import { describe, expect, it } from "vitest";
import { stepOutputLabel, triggerTagText } from "../src/copy/workflows.ts";
import { stepFace, stepIcon, stepKind, stepSummary, workflowTriggerKind } from "../src/pages/workflows/step-face.ts";
import type { PaletteNodeItem } from "../src/types.ts";

const item = (patch: Partial<PaletteNodeItem>): PaletteNodeItem =>
  ({
    type: "x",
    label: "X",
    summary: "",
    role: "action",
    category: "logic",
    sourceKind: "core",
    isBrickEnabled: true,
    maturity: "production",
    inputs: [],
    outputs: [],
    config: {},
    ...patch,
  }) as PaletteNodeItem;

describe("step face (story 9.1)", () => {
  it("the kind line uses the step picker's groups: Trigger, Logic, Data, the brick's name, the app's name", () => {
    expect(stepKind("trigger", undefined)).toBe("Trigger");
    expect(stepKind("action", item({ category: "triggers" }))).toBe("Trigger");
    expect(stepKind("logic", item({ category: "logic" }))).toBe("Logic");
    expect(stepKind("action", item({ category: "data" }))).toBe("Data");
    expect(stepKind("action", item({ category: "brick-actions", brickDisplayName: "Credit wallet" }))).toBe("Credit wallet");
    expect(stepKind("action", item({ category: "brick-actions" }))).toBe("Brick");
    expect(stepKind("action", item({ category: "integrations", app: "google-sheets" }))).toBe("Google sheets");
    expect(stepKind("action", item({ category: "http" }))).toBe("Apps");
    // A type the palette does not know: by its role.
    expect(stepKind("logic", undefined)).toBe("Logic");
    expect(stepKind("action", undefined)).toBe("Step");
  });

  it("picks an icon by trigger kind and step type", () => {
    expect(stepIcon("core.webhook", "trigger", undefined)).toBe(WebhooksLogoIcon);
    expect(stepIcon("core.brick_event", "trigger", undefined)).toBe(LightningIcon);
    expect(stepIcon("logic.if", "logic", item({ category: "logic" }))).toBe(GitForkIcon);
    expect(stepIcon("int:slack.post", "action", item({ category: "integrations" }))).toBe(PlugsConnectedIcon);
  });

  it("summarises up to two simple settings in one line, skipping bookkeeping and empty values", () => {
    expect(stepSummary(undefined)).toBeUndefined();
    expect(stepSummary({})).toBeUndefined();
    expect(stepSummary({ lastAuthor: "agent:x", _pos: 1, empty: "  ", nested: { a: 1 } })).toBeUndefined();
    expect(stepSummary({ path: "amount", lastAuthor: "agent:x", currency: "USD", third: 3 })).toBe("path: amount · currency: USD");
    expect(stepSummary({ flag: true, n: 50 })).toBe("flag: true · n: 50");
    const long = stepSummary({ expression: "a".repeat(200) })!;
    expect(long.length).toBe(80);
    expect(long.endsWith("…")).toBe(true);
  });

  it("labels branch outputs (yes and no for true and false) and leaves a single output unlabelled", () => {
    expect(stepOutputLabel("true", "True")).toBe("yes");
    expect(stepOutputLabel("false", undefined)).toBe("no");
    expect(stepOutputLabel("case_gold", "Gold tier")).toBe("gold tier");
    const node = { id: "n1", type: "logic.if", label: "If balance is low", data: { condition: "balance < 50" } };
    const branch = stepFace(
      node,
      "logic",
      {
        inputs: [{ id: "in", dataType: "any" }],
        outputs: [
          { id: "true", label: "True", dataType: "any" },
          { id: "false", label: "False", dataType: "any" },
        ],
      },
      item({ category: "logic" }),
    );
    expect(branch).toMatchObject({
      kind: "Logic",
      name: "If balance is low",
      summary: "condition: balance < 50",
      inputs: ["in"],
      outputs: [
        { id: "true", label: "yes" },
        { id: "false", label: "no" },
      ],
    });
    const single = stepFace(node, "logic", { inputs: [], outputs: [{ id: "out", label: "Output", dataType: "any" }] }, undefined);
    expect(single.outputs).toEqual([{ id: "out" }]);
    // A step with no declared input still takes one, unless it is a trigger.
    expect(single.inputs).toEqual(["in"]);
    expect(stepFace({ id: "t", type: "trigger.manual", data: {} }, "trigger", { inputs: [], outputs: [] }, undefined)).toMatchObject({
      kind: "Trigger",
      name: "t",
      inputs: [],
      outputs: [{ id: "out" }],
    });
  });

  it("names the trigger in the canvas bar; a workflow without one starts by hand", () => {
    expect(triggerTagText(undefined)).toBe("Manual trigger");
    expect(triggerTagText("webhook")).toBe("Webhook trigger");
    expect(triggerTagText("schedule")).toBe("Schedule trigger");
    expect(triggerTagText("queue")).toBe("Queue trigger");
    expect(triggerTagText("event")).toBe("Event trigger");
    expect(triggerTagText("something-new")).toBe("Trigger");
  });
});

describe("workflow trigger kind (story 9.1 review)", () => {
  const isTrigger = (type: string) => type === "core.webhook" || type === "core.schedule" || type.startsWith("trigger.");

  it("comes from the trigger step, even when the workflow record still says manual", () => {
    const wf = { trigger: { kind: "manual" as const }, nodes: [{ id: "a", type: "core.webhook", label: "Webhook", data: {} }] };
    expect(workflowTriggerKind(wf, isTrigger)).toBe("webhook");
    expect(triggerTagText(workflowTriggerKind(wf, isTrigger))).toBe("Webhook trigger");
    expect(workflowTriggerKind({ ...wf, nodes: [{ id: "s", type: "core.schedule", label: "At 2am", data: {} }] }, isTrigger)).toBe("schedule");
  });

  it("falls back to the workflow record when no step is the trigger", () => {
    expect(workflowTriggerKind({ trigger: { kind: "schedule", cron: "0 2 * * *" }, nodes: [] } as never, isTrigger)).toBe("schedule");
    expect(workflowTriggerKind({ trigger: undefined, nodes: [] } as never, isTrigger)).toBe("manual");
  });
});
