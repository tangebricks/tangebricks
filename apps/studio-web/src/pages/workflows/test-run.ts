import { SEND_TO_EMPTY, SEND_TO_EMPTY_COPY, correctedTriggerPath } from "@tangebricks/sdk";
import type { PinnedNodeOutputRecord, TestStepResponse, TestStepStructuredError, WorkflowRunApiResponse } from "../../api.ts";
import { STEP_TEST_COPY } from "../../copy/workflows.ts";
import { isDryOutput } from "../../dry-output.ts";
import { DEFAULT_CATALOG, getCatalogNodeDefinition } from "../../types.ts";
import type { CatalogBrickManifest, WorkflowDefinition } from "../../types.ts";
import type { StepRunMark } from "../../ui/canvas/step-card.tsx";

// Story 9.7 (R6, R7; story 9.2's server contract): what the Test tab and the header's Test read from a step test or a
// workflow test run. A brick step tested without running is "dry": its output says `sent: false` and `mode: "dry"`,
// with what it would do. A dry output is never offered as pinned data or as input for the next step, and a test run is
// never rerun: the server refuses both (DRY_OUTPUT_NOT_PINNABLE, TEST_RUN_NOT_RERUNNABLE), so the screen never offers it.

/** What a dry step would have done: a sentence, the detail (the message that would be sent) and the "not sent" note. */
export interface DryPreview {
  summary: string;
  wouldDo: Record<string, unknown>;
  note: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDry(value: unknown): boolean {
  return isRecord(value) && value.sent === false && value.mode === "dry";
}

export { isDryOutput };

/**
 * Whether testing this step really reaches outside Studio (the runtime's isExternalStep): an HTTP request, an app
 * operation, or a step that writes. A brick action is the exception: Studio tests it without sending (story 9.2).
 */
export function reachesOutside(
  nodeType: string,
  catalog: Record<string, CatalogBrickManifest> | null | undefined,
  integrations?: Parameters<typeof getCatalogNodeDefinition>[2],
): boolean {
  if (nodeType === "core.http_request" || nodeType === "integration.operation" || nodeType.startsWith("int:")) return true;
  const bricks = catalog ?? DEFAULT_CATALOG;
  if (Object.values(bricks).some((brick) => (brick.nodes ?? []).some((n) => n.type === nodeType))) return false;
  const def = getCatalogNodeDefinition(nodeType, bricks, integrations);
  // An unknown type falls back to a guess; only a known definition says it writes.
  return def.type === nodeType && def.executor !== nodeType && def.sideEffects === "write";
}

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    isRecord(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) : v,
  );
}

/** Whether a step's settings differ from the ones the last test run used (`snapshot`, their JSON then). */
export function settingsChanged(config: Record<string, unknown>, snapshot: string | undefined): boolean {
  if (snapshot === undefined) return false;
  try {
    return sortedJson(config) !== sortedJson(JSON.parse(snapshot));
  } catch {
    return true;
  }
}

/** A dry output's preview, or null for any other output. */
export function dryPreviewOf(value: unknown): DryPreview | null {
  const dry = isDry(value) ? value : isRecord(value) && isDry(value.out) ? value.out : null;
  if (!isRecord(dry)) return null;
  return {
    summary: typeof dry.summary === "string" ? dry.summary : "",
    wouldDo: isRecord(dry.wouldDo) ? dry.wouldDo : {},
    note: typeof dry.note === "string" ? dry.note : "",
  };
}

/** A recorded preview (JSON text, possibly cut short) as a value; text that isn't JSON stays text. */
export function parsePreview(raw: string | null | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { raw };
  }
}

/** Pretty JSON for a recorded preview; text that isn't JSON is shown as it is. */
export function prettyPreview(raw: string | null | undefined): string {
  if (!raw) return "{}";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** One row of a result shown as a table: the field's path, its type and its value as text. */
export interface ResultRow {
  path: string;
  type: string;
  value: string;
}

/** A result flattened to rows, one per leaf value (`message.to`, `items[0].id`). */
export function flattenRows(value: unknown, prefix = "", rows: ResultRow[] = []): ResultRow[] {
  if (value === null || value === undefined || typeof value !== "object") {
    rows.push({ path: prefix || "value", type: value === null ? "null" : typeof value, value: value === undefined ? "" : String(value) });
    return rows;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) rows.push({ path: prefix || "value", type: "array", value: "[]" });
    value.forEach((item, index) => flattenRows(item, prefix ? `${prefix}[${index}]` : `[${index}]`, rows));
    return rows;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) rows.push({ path: prefix || "value", type: "object", value: "{}" });
  for (const [key, child] of entries) flattenRows(child, prefix ? `${prefix}.${key}` : key, rows);
  return rows;
}

/** A step's output as the next step receives it: a lone `out` is unwrapped, as the runner hands it on. */
function unwrapOut(value: unknown): unknown {
  return isRecord(value) && "out" in value && Object.keys(value).length === 1 ? value.out : value;
}

export type InputSource = "sample" | "pinned" | "earlier";

/** The inputs a step test can start from, beside the sample: the step before it's pinned data and its last output. */
export interface InputChoices {
  /** The step whose output feeds this one (the first incoming connection), if any. */
  upstreamId: string | null;
  pinned: unknown;
  hasPinned: boolean;
  earlier: unknown;
  hasEarlier: boolean;
}

export interface PinSources {
  pinnedStepOutputs: Record<string, Record<string, unknown>>;
  pinnedOutputsByWorkflow: Record<string, Record<string, PinnedNodeOutputRecord>>;
}

/** The pinned output of a step, if it has one. */
export function pinnedOutputOf(pins: PinSources, workflowId: string, nodeId: string): { pinned: boolean; output: unknown } {
  const record = pins.pinnedOutputsByWorkflow[workflowId]?.[nodeId];
  if (record) return { pinned: true, output: record.output };
  // Only this workflow's key: a bare step id may be another workflow's step.
  const flat = pins.pinnedStepOutputs[`${workflowId}:${nodeId}`];
  return flat !== undefined ? { pinned: true, output: flat } : { pinned: false, output: undefined };
}

export function inputChoices(
  workflow: WorkflowDefinition,
  nodeId: string,
  pins: PinSources,
  stepResults: Record<string, TestStepResponse>,
  lastRun: WorkflowRunApiResponse | null,
): InputChoices {
  const upstreamId = workflow.edges.find((e) => e.target === nodeId)?.source ?? null;
  const none: InputChoices = { upstreamId, pinned: undefined, hasPinned: false, earlier: undefined, hasEarlier: false };
  if (!upstreamId) return none;
  const pin = pinnedOutputOf(pins, workflow.id, upstreamId);
  // The step before's last output: its own test, else the last test run. A dry output was never sent, so it isn't data.
  const own = stepResults[`${workflow.id}:${upstreamId}`] ?? null;
  const fromRun = lastRun && Object.hasOwn(lastRun.outputs ?? {}, upstreamId) && !lastRun.failed?.[upstreamId] ? lastRun.outputs[upstreamId] : undefined;
  const earlierRaw = own ? (own.status === "succeeded" ? own.output : undefined) : fromRun;
  const hasEarlier = earlierRaw !== undefined && !isDryOutput(earlierRaw);
  return {
    upstreamId,
    pinned: pin.pinned ? unwrapOut(pin.output) : undefined,
    hasPinned: pin.pinned && !isDryOutput(pin.output),
    earlier: hasEarlier ? unwrapOut(earlierRaw) : undefined,
    hasEarlier,
  };
}

/** The input a step test starts from: pinned data, else the step before's output, else the sample. */
export function defaultInputSource(choices: InputChoices): InputSource {
  if (choices.hasPinned) return "pinned";
  if (choices.hasEarlier) return "earlier";
  return "sample";
}

/** A step's latest result, from its own test or from the workflow's last test run. */
export interface StepResultView {
  origin: "step" | "run";
  status: "succeeded" | "failed" | "skipped";
  /** A brick step checked and described, never sent. */
  dry: boolean;
  /** A step that reached outside Studio during a test run. */
  sentForReal: boolean;
  /** A test-run step not run because it comes after one that wasn't sent. */
  notRun: boolean;
  durationMs: number | null;
  output: unknown;
  error: TestStepStructuredError | null;
}

// `{{steps.<id>.output.<path>}}`, or its short form `{{<id>.output.<path>}}`.
const MISSING_INPUT = /RUN_STEP_MISSING_INPUT: Step "[^"]*" field "([^"]+)" mapped to "\{\{\s*(?:steps\.)?([^.}\s]+)\.output\.([^}\s]+)\s*\}\}"/;

/**
 * Story 9.13: a stored setting that names a field where its earlier step doesn't put it (`status` for Entity Record
 * Created, which holds the record under `record`) fails the run with RUN_STEP_MISSING_INPUT. When the trigger's output
 * shape says where the field is, the fix names that path, and the setting to change.
 */
export function withPathFix(error: TestStepStructuredError, workflow: WorkflowDefinition): TestStepStructuredError {
  // Story 9.13 review: Send message with its settings and an empty Send to says so in Studio's words.
  if (error.message.includes(SEND_TO_EMPTY) || error.why === SEND_TO_EMPTY_COPY.why) {
    return { ...error, why: STEP_TEST_COPY.error.sendToEmpty.why, whatToDo: STEP_TEST_COPY.error.sendToEmpty.fix, field: "to" };
  }
  const match = MISSING_INPUT.exec(`${error.message} ${error.why}`);
  if (!match) return error;
  const [, setting, sourceId, path] = match as unknown as [string, string, string, string];
  const source = workflow.nodes.find((n) => n.id === sourceId);
  const right = source ? correctedTriggerPath(source.type, path) : undefined;
  if (!source || !right) return error;
  return {
    ...error,
    whatToDo: STEP_TEST_COPY.error.pathFix(source.label ?? source.id, path, `{{steps.${sourceId}.output.${right}}}`),
    field: setting,
  };
}

/** What failed, when the server gave a message but not what, why and a fix. */
function plainError(message: string): TestStepStructuredError {
  return { message, whatHappened: message, why: "", whatToDo: "" };
}

/**
 * `external`: the step reaches outside Studio when it runs (reachesOutside). Its own test then really sent it, unless it
 * came back dry.
 */
export function stepResultView(
  stepResult: TestStepResponse | null,
  lastRun: WorkflowRunApiResponse | null,
  nodeId: string,
  external = false,
): StepResultView | null {
  if (stepResult) {
    const dry = stepResult.mode === "dry" || isDryOutput(stepResult.output);
    return {
      origin: "step",
      status: stepResult.status,
      dry,
      sentForReal: external && !dry,
      notRun: false,
      durationMs: stepResult.durationMs,
      output: stepResult.output,
      error: stepResult.status === "failed" ? (stepResult.error ?? plainError("The step failed.")) : null,
    };
  }
  if (!lastRun) return null;
  const events = (lastRun.stepEvents ?? []).filter((e) => e.nodeId === nodeId);
  const last = events[events.length - 1];
  const failed = lastRun.failed?.[nodeId];
  const notRun = (lastRun.notRun ?? []).includes(nodeId);
  const skipped = notRun || (lastRun.skipped ?? []).includes(nodeId) || last?.status === "skipped";
  const hasOutput = Object.hasOwn(lastRun.outputs ?? {}, nodeId);
  if (!failed && !skipped && !hasOutput && !last) return null;
  const output = hasOutput ? lastRun.outputs[nodeId] : last ? parsePreview(last.outputPreview) : {};
  const status = failed || last?.status === "failed" ? "failed" : skipped ? "skipped" : "succeeded";
  return {
    origin: "run",
    status,
    dry: (lastRun.notSent ?? []).includes(nodeId) || isDryOutput(output),
    sentForReal: (lastRun.sentForReal ?? []).includes(nodeId),
    notRun,
    durationMs: last ? last.durationMs : null,
    output,
    error: status === "failed" ? (lastRun.stepErrors?.[nodeId] ?? plainError(failed ?? last?.errorStack?.split("\n")[0] ?? "The step failed.")) : null,
  };
}

/**
 * What the step card says beside its dot after a test run: the run's lists when the card shows that run, else (a
 * replayed test run) a dry recorded output.
 */
export function stepRunMark(
  nodeId: string,
  telemetry: { runId: string; outputPreview: string } | undefined,
  lastRun: WorkflowRunApiResponse | null,
): StepRunMark | undefined {
  if (!telemetry) return undefined;
  if (lastRun && telemetry.runId === lastRun.runId) {
    if ((lastRun.sentForReal ?? []).includes(nodeId)) return "sent_for_real";
    if ((lastRun.notSent ?? []).includes(nodeId)) return "not_sent";
    if ((lastRun.notRun ?? []).includes(nodeId)) return "not_run";
    return undefined;
  }
  return isDryOutput(parsePreview(telemetry.outputPreview)) ? "not_sent" : undefined;
}

/** A test run as the header's Test reports it. */
export interface TestRunSummary {
  passed: boolean;
  notSent: string[];
  sentForReal: string[];
  notRun: string[];
  errors: Array<{ nodeId: string; error: TestStepStructuredError }>;
}

export function testRunSummary(run: WorkflowRunApiResponse): TestRunSummary {
  const errorIds = new Set([...Object.keys(run.stepErrors ?? {}), ...Object.keys(run.failed ?? {})]);
  return {
    passed: (run.runStatus ?? run.status) === "succeeded",
    notSent: run.notSent ?? [],
    sentForReal: run.sentForReal ?? [],
    notRun: run.notRun ?? [],
    errors: [...errorIds].map((nodeId) => ({ nodeId, error: run.stepErrors?.[nodeId] ?? plainError(run.failed?.[nodeId] ?? "The step failed.") })),
  };
}

/** The JSON a person typed, or why it can't be read. Empty text is an empty object. */
export function readJson(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export const DEFAULT_SAMPLE = "{}";

/**
 * Story 9.8: why Rerun from a step of a replayed run is not offered now, or null: the person can't run tests (AD-13), the
 * run was a test run (story 9.2's server refuses to rerun one), or a run is already going.
 */
export function rerunDisabledReason(gate: { allowed: boolean; reason?: string | null }, testRun: boolean, busy: boolean): string | null {
  if (!gate.allowed) return gate.reason ?? "";
  if (testRun) return STEP_TEST_COPY.replay.testRun;
  if (busy) return STEP_TEST_COPY.replay.busy;
  return null;
}
