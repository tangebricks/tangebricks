// Story 14.15: the data a rerun starts with. A run's trigger data is kept only as its trigger step's recorded output: with
// secret values hidden, and shortened when it is large. A rerun uses it when it is all there; otherwise it says so and runs
// nothing, unless no step it runs reads that data.
import type { GraphNode, Registry } from "@tangebricks/sdk";
import { isTelemetryPreviewTruncated } from "@tangebricks/telemetry";
import type { StepEvent } from "@tangebricks/telemetry";
import { extractStepExpressionPills, resolveStepExpressions } from "./expressions.ts";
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

function recordedPayload(trigger: GraphNode, registry: Registry, events: readonly StepEvent[]): { payload: unknown } | undefined {
  const event = events.filter((e) => e.nodeId === trigger.id && e.status === "succeeded").at(-1);
  // A pinned trigger step shows the pin, not what the run was started with.
  if (!event || event.fromPinned || event.inputPreview.includes(`"${TRIGGER_DATA_REPLACED}":true`)) return undefined;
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
  const triggers = graph.nodes.filter((n) => registry.get(n.type)?.category === "trigger");
  // The trigger step itself hands all of the data on.
  const readsAll = triggers.some((t) => running.has(t.id));
  const read = steps.flatMap((n) => textsIn(n.data).flatMap(extractStepExpressionPills)).filter((p) => p.sourceKind === "trigger");
  if (!readsAll && read.length === 0) return { ok: true, payload: {} };
  const kept = triggers.length === 1 ? recordedPayload(triggers[0]!, registry, events) : undefined;
  if (!kept) return { ok: false };
  const hidden = readsAll ? hasHidden(kept.payload) : read.some((p) => hasHidden(resolveStepExpressions(p.raw, {}, kept.payload)));
  return hidden ? { ok: false } : { ok: true, payload: kept.payload };
}
