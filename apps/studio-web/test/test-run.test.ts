// Story 9.7: what the Test tab and the header's Test read from a step test or a workflow test run (story 9.2's shape).
import { describe, expect, it } from "vitest";
import type { TestStepResponse, WorkflowRunApiResponse } from "../src/api.ts";
import {
  defaultInputSource,
  dryPreviewOf,
  flattenRows,
  inputChoices,
  isDryOutput,
  pinnedOutputOf,
  reachesOutside,
  readJson,
  settingsChanged,
  stepResultView,
  stepRunMark,
  testRunSummary,
} from "../src/pages/workflows/test-run.ts";
import type { WorkflowDefinition } from "../src/types.ts";

const DRY = {
  out: {
    sent: false,
    mode: "dry",
    nodeType: "omnichannel-outbound.send_message",
    summary: "Would send an email to priya@example.com.",
    wouldDo: { channel: "email", to: "priya@example.com", subject: "Low balance" },
    note: "Nothing was sent.",
  },
};

const workflow: WorkflowDefinition = {
  id: "wf_alert",
  name: "Low balance alert",
  nodes: [
    { id: "trig", type: "core.brick_event", label: "Balance changed", data: {} },
    { id: "check", type: "core.if", label: "Below 50", data: {} },
    { id: "send", type: "omnichannel-outbound.send_message", label: "Send message", data: {} },
    { id: "after", type: "core.http_request", label: "After send", data: {} },
  ],
  edges: [
    { id: "e1", source: "trig", target: "check", sourceHandle: "out", targetHandle: "in" },
    { id: "e2", source: "check", target: "send", sourceHandle: "true", targetHandle: "in" },
    { id: "e3", source: "send", target: "after", sourceHandle: "out", targetHandle: "in" },
  ],
};

const testRun = (over: Partial<WorkflowRunApiResponse> = {}): WorkflowRunApiResponse => ({
  ok: true,
  runId: "run_t1",
  workflowId: "wf_alert",
  revision: 4,
  triggerType: "test",
  workspaceId: "ws_1",
  status: "queued",
  runStatus: "succeeded",
  mode: "test",
  notSent: ["send"],
  notRun: ["after"],
  sentForReal: [],
  durationMs: 12,
  outputs: { trig: { out: { balance: 20 } }, check: { out: { balance: 20 } }, send: DRY },
  failed: {},
  skipped: ["after"],
  stepEvents: [
    {
      eventId: "ev1",
      runId: "run_t1",
      workflowId: "wf_alert",
      revision: 4,
      nodeId: "send",
      status: "succeeded",
      durationMs: 3,
      retries: 0,
      inputPreview: "{}",
      outputPreview: JSON.stringify(DRY),
      createdAt: "2026-12-08T10:00:00.000Z",
    },
  ],
  ...over,
});

const stepResult = (over: Partial<TestStepResponse>): TestStepResponse => ({
  ok: true,
  runId: "rehearsal:1",
  workflowId: "wf_alert",
  revision: 4,
  nodeId: "check",
  nodeType: "core.if",
  status: "succeeded",
  durationMs: 2,
  inputPreview: "{}",
  outputPreview: "{}",
  output: { out: { balance: 20 } },
  ...over,
});

const NO_PINS = { pinnedStepOutputs: {}, pinnedOutputsByWorkflow: {} };

describe("story 9.7: test results", () => {
  it("knows a dry output, as the runtime does, and reads what it would do", () => {
    expect(isDryOutput(DRY)).toBe(true);
    expect(isDryOutput(DRY.out)).toBe(true);
    expect(isDryOutput({ out: { sent: true } })).toBe(false);
    expect(isDryOutput({ out: 15 })).toBe(false);
    expect(dryPreviewOf(DRY)).toEqual({ summary: DRY.out.summary, wouldDo: DRY.out.wouldDo, note: "Nothing was sent." });
    expect(dryPreviewOf({ out: 15 })).toBeNull();
  });

  it("flattens a result to one row per value", () => {
    expect(flattenRows({ out: { to: "a@b.c", items: [{ id: 1 }], none: null, empty: {} } })).toEqual([
      { path: "out.to", type: "string", value: "a@b.c" },
      { path: "out.items[0].id", type: "number", value: "1" },
      { path: "out.none", type: "null", value: "null" },
      { path: "out.empty", type: "object", value: "{}" },
    ]);
    expect(flattenRows(15)).toEqual([{ path: "value", type: "number", value: "15" }]);
  });

  it("offers pinned data and the step before's last output, never a dry one", () => {
    const fromRun = inputChoices(workflow, "send", NO_PINS, {}, testRun());
    expect(fromRun).toMatchObject({ upstreamId: "check", hasEarlier: true, earlier: { balance: 20 }, hasPinned: false });
    expect(defaultInputSource(fromRun)).toBe("earlier");
    // The step after Send message: its last output was dry, so it isn't input.
    const afterDry = inputChoices(workflow, "after", NO_PINS, {}, testRun());
    expect(afterDry.hasEarlier).toBe(false);
    expect(defaultInputSource(afterDry)).toBe("sample");
    const pinned = inputChoices(
      workflow,
      "send",
      { pinnedStepOutputs: {}, pinnedOutputsByWorkflow: { wf_alert: { check: { output: { out: { balance: 5 } }, pinnedAt: "x" } } } },
      {},
      null,
    );
    expect(pinned).toMatchObject({ hasPinned: true, pinned: { balance: 5 } });
    expect(defaultInputSource(pinned)).toBe("pinned");
    // A step test of the step before wins over the test run.
    const own = inputChoices(workflow, "send", NO_PINS, { "wf_alert:check": stepResult({ output: { out: { balance: 7 } } }) }, testRun());
    expect(own.earlier).toEqual({ balance: 7 });
    expect(inputChoices(workflow, "trig", NO_PINS, {}, testRun()).upstreamId).toBeNull();
  });

  it("shows a step's own test, else its result in the last test run", () => {
    const own = stepResultView(stepResult({ nodeId: "send", mode: "dry", sent: false, output: DRY }), testRun(), "send");
    expect(own).toMatchObject({ origin: "step", status: "succeeded", dry: true, error: null });
    const fromRun = stepResultView(null, testRun(), "send");
    expect(fromRun).toMatchObject({ origin: "run", status: "succeeded", dry: true, sentForReal: false, durationMs: 3 });
    expect(stepResultView(null, testRun(), "after")).toMatchObject({ origin: "run", status: "skipped", notRun: true });
    const failed = stepResultView(
      null,
      testRun({
        runStatus: "failed",
        notSent: [],
        failed: { send: "DRY_RUN_INVALID_INPUT: bad recipient" },
        stepErrors: {
          send: { message: "m", whatHappened: "Send message can't run.", why: "The recipient isn't an email.", whatToDo: "Fix it.", field: "recipient" },
        },
      }),
      "send",
    );
    expect(failed).toMatchObject({ status: "failed", error: { why: "The recipient isn't an email.", field: "recipient" } });
    expect(stepResultView(null, null, "send")).toBeNull();
  });

  it("marks a card not sent, sent for real or not run, from the run it shows", () => {
    const run = testRun({ sentForReal: ["check"] });
    const shown = (nodeId: string) => ({ runId: "run_t1", outputPreview: nodeId === "send" ? JSON.stringify(DRY) : "{}" });
    expect(stepRunMark("send", shown("send"), run)).toBe("not_sent");
    expect(stepRunMark("check", shown("check"), run)).toBe("sent_for_real");
    expect(stepRunMark("after", shown("after"), run)).toBe("not_run");
    expect(stepRunMark("trig", shown("trig"), run)).toBeUndefined();
    // A replayed test run: the recorded dry output says it.
    expect(stepRunMark("send", { runId: "run_old", outputPreview: JSON.stringify(DRY) }, null)).toBe("not_sent");
    expect(stepRunMark("send", undefined, run)).toBeUndefined();
  });

  it("sums a test run up, with every failed step's what, why and fix", () => {
    expect(testRunSummary(testRun())).toEqual({ passed: true, notSent: ["send"], sentForReal: [], notRun: ["after"], errors: [] });
    const failed = testRunSummary(testRun({ runStatus: "failed", failed: { check: "boom" } }));
    expect(failed.passed).toBe(false);
    expect(failed.errors).toEqual([{ nodeId: "check", error: { message: "boom", whatHappened: "boom", why: "", whatToDo: "" } }]);
  });

  it("reads typed JSON, or says why it can't", () => {
    expect(readJson("")).toEqual({ ok: true, value: {} });
    expect(readJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(readJson("{a")).toMatchObject({ ok: false });
  });

  it("a step that reaches outside (HTTP, app operation, a known writing step) is external; a brick action and logic are not", () => {
    expect(reachesOutside("core.http_request", null)).toBe(true);
    expect(reachesOutside("int:stripe.create_charge", null)).toBe(true);
    expect(reachesOutside("core.batch", null)).toBe(true);
    expect(reachesOutside("omnichannel-outbound.send_message", null)).toBe(false);
    expect(reachesOutside("core.if", null)).toBe(false);
    expect(reachesOutside("made.up_type", null)).toBe(false);
  });

  it("an external step's own test that wasn't dry was sent for real; a dry one was not", () => {
    const real = stepResultView(stepResult({ nodeId: "call", output: { out: { status: 200 } } }), null, "call", true);
    expect(real).toMatchObject({ origin: "step", dry: false, sentForReal: true });
    const dry = stepResultView(stepResult({ nodeId: "send", mode: "dry", sent: false, output: DRY }), null, "send", true);
    expect(dry).toMatchObject({ dry: true, sentForReal: false });
    expect(stepResultView(stepResult({ nodeId: "check", output: { out: {} } }), null, "check")).toMatchObject({ sentForReal: false });
  });

  it("a pin is read only under this workflow's key, never a bare step id from another workflow", () => {
    const pins = { pinnedStepOutputs: { send: { out: { other: true } } }, pinnedOutputsByWorkflow: {} };
    expect(pinnedOutputOf(pins, "wf_alert", "send").pinned).toBe(false);
    const own = { pinnedStepOutputs: { "wf_alert:send": { out: { own: true } } }, pinnedOutputsByWorkflow: {} };
    expect(pinnedOutputOf(own, "wf_alert", "send").pinned).toBe(true);
  });

  it("settings changed since a test run compares values, not key order", () => {
    expect(settingsChanged({ a: 1, b: { c: 2, d: 3 } }, JSON.stringify({ b: { d: 3, c: 2 }, a: 1 }))).toBe(false);
    expect(settingsChanged({ a: 2 }, JSON.stringify({ a: 1 }))).toBe(true);
    expect(settingsChanged({ a: 2 }, undefined)).toBe(false);
  });
});
