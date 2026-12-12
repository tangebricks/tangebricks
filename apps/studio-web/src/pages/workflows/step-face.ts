import type { Icon } from "@phosphor-icons/react";
import {
  ArrowsClockwiseIcon,
  ArrowsSplitIcon,
  CalculatorIcon,
  ClockIcon,
  CubeIcon,
  DatabaseIcon,
  FunnelIcon,
  GitForkIcon,
  GlobeIcon,
  HandTapIcon,
  HourglassIcon,
  LightningIcon,
  PlugsConnectedIcon,
  QueueIcon,
  ShuffleIcon,
  SquaresFourIcon,
  WebhooksLogoIcon,
} from "@phosphor-icons/react";
import { STEP_KIND, stepOutputLabel } from "../../copy/workflows.ts";
import type { CatalogNodePort, PaletteNodeItem, WorkflowNode, WorkflowTrigger } from "../../types.ts";
import type { StepFace } from "../../ui/canvas/step-node.tsx";

// Story 9.1 (component-specs 17; the epic's 2026-12-07 decision on the kind line): what a step's card shows, worked
// out from the step, its ports and the palette item for its type. The kind line uses the step picker's groups: Trigger,
// Logic, Data, the brick's name, the app's name. The summary is one line of the step's settings. Branch outputs (more
// than one output) are labelled: yes and no for a true/false branch, else the port's own label.

/** The palette items by step type, for the kind line. */
export function paletteIndex(items: readonly PaletteNodeItem[]): Map<string, PaletteNodeItem> {
  const map = new Map<string, PaletteNodeItem>();
  for (const item of items) if (!map.has(item.type)) map.set(item.type, item);
  return map;
}

/** The kind line for a step. */
export function stepKind(role: "trigger" | "logic" | "action", item: PaletteNodeItem | undefined): string {
  if (role === "trigger" || item?.category === "triggers") return STEP_KIND.trigger;
  switch (item?.category) {
    case "logic":
      return STEP_KIND.logic;
    case "data":
      return STEP_KIND.data;
    case "http":
      return STEP_KIND.apps;
    case "brick-actions":
      return item.brickDisplayName ?? STEP_KIND.brick;
    case "integrations":
      return item.app ? appName(item.app) : STEP_KIND.apps;
    default:
      return role === "logic" ? STEP_KIND.logic : STEP_KIND.step;
  }
}

/** An app's id as a name: "google-sheets" reads "Google sheets". */
function appName(app: string): string {
  const words = app.replace(/[-_.]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : app;
}

/** The step's icon, from its type and kind. */
export function stepIcon(type: string, role: "trigger" | "logic" | "action", item: PaletteNodeItem | undefined): Icon {
  const t = type.toLowerCase();
  if (role === "trigger" || item?.category === "triggers") {
    if (t.includes("webhook")) return WebhooksLogoIcon;
    if (t.includes("schedule") || t.includes("cron")) return ClockIcon;
    if (t.includes("queue")) return QueueIcon;
    if (t.includes("manual")) return HandTapIcon;
    return LightningIcon;
  }
  if (item?.category === "brick-actions") return CubeIcon;
  if (item?.category === "integrations") return PlugsConnectedIcon;
  if (item?.category === "http" || t.includes("http")) return GlobeIcon;
  if (item?.category === "data") return DatabaseIcon;
  if (/\b(if|branch|condition)\b|\.if$|_if$/.test(t)) return GitForkIcon;
  if (t.includes("switch") || t.includes("split") || t.includes("route")) return ArrowsSplitIcon;
  if (t.includes("loop") || t.includes("each") || t.includes("repeat")) return ArrowsClockwiseIcon;
  if (t.includes("wait") || t.includes("delay") || t.includes("sleep")) return HourglassIcon;
  if (t.includes("filter")) return FunnelIcon;
  if (t.includes("math") || t.includes("calc")) return CalculatorIcon;
  if (t.includes("transform") || t.includes("map") || t.includes("pick")) return ShuffleIcon;
  return SquaresFourIcon;
}

/** Keys that are bookkeeping, not settings. */
const HIDDEN_KEY = /^(_|lastAuthor$|position$|pinned)/;
const SUMMARY_MAX = 80;

/** One line of the step's settings: up to two simple values, as `key: value`. Nothing when it has none. */
export function stepSummary(data: Record<string, unknown> | undefined): string | undefined {
  if (!data) return undefined;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (HIDDEN_KEY.test(key)) continue;
    if (typeof value === "string" && value.trim() !== "") parts.push(`${key}: ${value.trim()}`);
    else if (typeof value === "number" || typeof value === "boolean") parts.push(`${key}: ${String(value)}`);
    if (parts.length === 2) break;
  }
  if (parts.length === 0) return undefined;
  const line = parts.join(" · ").replace(/\s+/g, " ");
  return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX - 1)}…` : line;
}

/** The step's face: kind, icon, name, summary, its input port ids and its outputs (labelled when it branches). */
export function stepFace(
  node: WorkflowNode,
  role: "trigger" | "logic" | "action",
  ports: { inputs: CatalogNodePort[]; outputs: CatalogNodePort[] },
  item: PaletteNodeItem | undefined,
): StepFace {
  const isTrigger = role === "trigger" || item?.category === "triggers";
  const inputs = ports.inputs.length > 0 ? ports.inputs.map((p) => p.id) : isTrigger ? [] : ["in"];
  const outputPorts = ports.outputs.length > 0 ? ports.outputs : [{ id: "out", dataType: "any" as const }];
  const branches = outputPorts.length > 1;
  return {
    kind: stepKind(role, item),
    icon: stepIcon(node.type, role, item),
    name: node.label?.trim() || node.id,
    summary: stepSummary(node.data),
    inputs,
    outputs: outputPorts.map((p) => (branches ? { id: p.id, label: stepOutputLabel(p.id, p.label) } : { id: p.id })),
  };
}

/** The trigger kind a trigger step stands for, from its type: core.webhook is a webhook, core.schedule a schedule. */
function triggerStepKind(type: string): string {
  if (type.includes("webhook") || /^int:[^.]+\.trigger\./.test(type)) return "webhook";
  if (type.includes("schedule") || type.includes("cron")) return "schedule";
  if (type.includes("queue")) return "queue";
  if (type.includes("event") || type.includes("record_created")) return "event";
  if (type.includes("manual")) return "manual";
  return "trigger";
}

/**
 * The trigger kind the header's tag shows: the workflow's trigger step, when it has one (a new workflow's record says
 * manual until a step is the trigger, and adding the step doesn't change the record), else the workflow's own record.
 */
export function workflowTriggerKind(workflow: { nodes: readonly WorkflowNode[]; trigger?: WorkflowTrigger }, isTrigger: (type: string) => boolean): string {
  const step = workflow.nodes.find((node) => isTrigger(node.type));
  const trigger = workflow.trigger;
  const record = !trigger ? "manual" : typeof trigger === "string" ? trigger : trigger.kind;
  if (!step) return record;
  // Story 9.5: a brick's event step whose type names no kind ("Trigger") takes the record 'Choose a trigger' set with it.
  const kind = triggerStepKind(step.type);
  return kind === "trigger" && record === "event" ? record : kind;
}

/** The workflow's trigger step, if it has one. */
export function triggerStepOf<T extends { type: string }>(workflow: { nodes: readonly T[] }, isTrigger: (type: string) => boolean): T | null {
  return workflow.nodes.find((node) => isTrigger(node.type)) ?? null;
}

/** An event a turned-on brick declares: its trigger step's type, its name and the brick's name. */
export interface TriggerEventChoice {
  type: string;
  name: string;
  brick: string;
  data: PaletteNodeItem["defaultData"];
}

/**
 * Story 9.5 (R2; the epic's 2026-12-07 decision): the events 'Choose a trigger' offers are the trigger steps the
 * project's turned-on bricks declare, other than webhooks, schedules and queues (those are kinds of their own). The
 * generic core.brick_event is not declared by a brick, so it is not one of them.
 */
export function triggerEventChoices(items: readonly PaletteNodeItem[]): TriggerEventChoice[] {
  return items
    .filter((item) => item.sourceKind === "brick" && item.role === "trigger" && item.isBrickEnabled)
    .filter((item) => !["webhook", "schedule", "queue"].includes(triggerStepKind(item.type)))
    .map((item) => ({ type: item.type, name: item.label, brick: item.brickDisplayName ?? item.brickId ?? item.type, data: item.defaultData }));
}
