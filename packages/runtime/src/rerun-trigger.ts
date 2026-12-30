// Story 14.15: the data a rerun starts with. A run's trigger data is kept only as its trigger step's recorded output: with
// secret values hidden, and shortened when it is large. A rerun uses it when it is all there; otherwise it says so and runs
// nothing, unless no step it runs reads that data.
import type { GraphNode, Registry } from "@tangebricks/sdk";
import { isTelemetryPreviewTruncated } from "@tangebricks/telemetry";
import type { StepEvent } from "@tangebricks/telemetry";
import { extractStepExpressionPills, resolveStepExpressions } from "./expressions.ts";
import type { ParsedPillExpression } from "./expressions.ts";
import { computeDownstreamSubgraph } from "./run.ts";
import type { Graph } from "./run.ts";

/** What redaction leaves where a value was hidden (`[REDACTED]`, `[REDACTED:jwt]`). */
const HIDDEN = "[REDACTED";
/** In a reused trigger step's input: the rerun was sent other trigger data than that step's output shows. */
const TRIGGER_DATA_REPLACED = "triggerDataReplaced";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const hasHidden = (value: unknown) => (JSON.stringify(value) ?? "").includes(HIDDEN);

/** Every text in a step's settings, however deep. */
function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(textsIn);
}

/** The payload inside a trigger step's output, by its executor; undefined when the output does not show it exactly. */
function payloadIn(executor: string | undefined, type: string, out: unknown): { payload: unknown } | undefined {
  if (type === "trigger.manual" || type === "trigger.queue") return { payload: out };
  if (!isRecord(out)) return undefined;
  if (executor === "executeWebhookTrigger" && out.trigger === "webhook" && Object.hasOwn(out, "body")) return { payload: out.body };
  // These two put a payload that is no object under one field: an object of only that field can't be told from it.
  const [field, wrapper] =
    executor === "executeEntityRecordCreatedTrigger" ? ["record", "value"] : executor === "executeInboundWebhookTrigger" ? ["event", "payload"] : [];
  const held = field ? out[field] : undefined;
  if (!isRecord(held) || (Object.keys(held).length === 1 && Object.hasOwn(held, wrapper!))) return undefined;
  return { payload: held };
}

/** The expressions in a step's settings. */
const pillsIn = (data: unknown): ParsedPillExpression[] => textsIn(data).flatMap(extractStepExpressionPills);

/** The steps whose outputs a step's settings read. */
export const stepsReadBy = (data: unknown): ReadonlySet<string> => new Set(pillsIn(data).flatMap((p) => (p.nodeId ? [p.nodeId] : [])));

/** Whether an expression reads a value that was hidden, or a field of one: an object under a secret's name is hidden whole. */
function readsHidden(pill: ParsedPillExpression, outputs: Readonly<Record<string, unknown>>, payload: unknown): boolean {
  const path = pill.token.split(".").map((part) => part.trim());
  const start = pill.sourceKind === "steps" ? 3 : 2;
  const read = resolveStepExpressions(pill.raw, outputs, payload);
  if (hasHidden(read)) return true;
  for (let end = start; end < path.length; end += 1) {
    const above = resolveStepExpressions(`{{${path.slice(0, end).join(".")}}}`, outputs, payload);
    if (typeof above === "string" && above.includes(HIDDEN)) return true;
  }
  // A field name that was hidden itself: what is missing may be that field.
  const source = pill.sourceKind === "steps" ? outputs[pill.nodeId!] : payload;
  return read === undefined && /\[REDACTED[^"]*":/.test(JSON.stringify(source) ?? "");
}

/** The first reused step whose output has a hidden value that a step of the rerun reads by an expression, or null. */
export function hiddenOutputRead(graph: Graph, fromNodeId: string, reused: Readonly<Record<string, unknown>>): string | null {
  const running = computeDownstreamSubgraph(graph, fromNodeId);
  const pills = graph.nodes.filter((n) => running.has(n.id)).flatMap((n) => pillsIn(n.data));
  return pills.find((p) => p.nodeId && !running.has(p.nodeId) && Object.hasOwn(reused, p.nodeId) && readsHidden(p, reused, {}))?.nodeId ?? null;
}

const lastSucceeded = (trigger: GraphNode, events: readonly StepEvent[]) => events.filter((e) => e.nodeId === trigger.id && e.status === "succeeded").at(-1);
/** The trigger step's output is not what its run started with: it was pinned, or an earlier rerun was sent other data. */
const notItsData = (event: StepEvent) => Boolean(event.fromPinned) || event.inputPreview.includes(`"${TRIGGER_DATA_REPLACED}":true`);

const triggersOf = (graph: Graph, registry: Registry) => graph.nodes.filter((n) => registry.get(n.type)?.category === "trigger");

/** Whether the source run's trigger step shows other data than the run had. A rerun of it notes that again for the next one. */
export const triggerDataReplacedIn = (graph: Graph, registry: Registry, events: readonly StepEvent[]): boolean =>
  triggersOf(graph, registry).some((t) => {
    const event = lastSucceeded(t, events);
    return event !== undefined && notItsData(event);
  });

function recordedPayload(trigger: GraphNode, registry: Registry, events: readonly StepEvent[]): { payload: unknown } | undefined {
  const event = lastSucceeded(trigger, events);
  if (!event || notItsData(event)) return undefined;
  if (isTelemetryPreviewTruncated(event.outputPreview).truncated) return undefined;
  try {
    const output: unknown = JSON.parse(event.outputPreview);
    if (!isRecord(output) || !Object.hasOwn(output, "out")) return undefined;
    return payloadIn((registry.get(trigger.type) as { executor?: string } | undefined)?.executor, trigger.type, output.out);
  } catch {
    return undefined;
  }
}

/**
 * The trigger data for a rerun that was sent none, from the source run's recorded steps. `ok: false` when a step that will
 * run reads data that is not kept, or whose value was hidden.
 */
export function triggerDataForRerun(
  graph: Graph,
  fromNodeId: string,
  registry: Registry,
  events: readonly StepEvent[],
): { ok: true; payload: unknown } | { ok: false } {
  const running = computeDownstreamSubgraph(graph, fromNodeId);
  const steps = graph.nodes.filter((n) => running.has(n.id));
  const triggers = triggersOf(graph, registry);
  // The trigger step itself hands all of the data on.
  const readsAll = triggers.some((t) => running.has(t.id));
  const read = steps.flatMap((n) => pillsIn(n.data)).filter((p) => p.sourceKind === "trigger");
  if (!readsAll && read.length === 0) return { ok: true, payload: {} };
  const kept = triggers.length === 1 ? recordedPayload(triggers[0]!, registry, events) : undefined;
  if (!kept) return { ok: false };
  const hidden = readsAll ? hasHidden(kept.payload) : read.some((p) => readsHidden(p, {}, kept.payload));
  return hidden ? { ok: false } : { ok: true, payload: kept.payload };
}
