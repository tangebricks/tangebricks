// Story 9.5 review: what a workflow's trigger step is, decided once. apply.ts (set_workflow_trigger), ops.ts (conflict
// targets) and Studio (isTriggerNodeType) all ask this, so a trigger step from a brick or an imported API that is no
// longer in the registry is still the trigger step, and is replaced rather than joined by a second one.

/**
 * True for a trigger step's type: the registry says so (`category`), or the type is one of the trigger shapes
 * (`trigger.*`, core.webhook, core.schedule, core.brick_event, `core.trigger_*`, an imported API's `int:<app>.trigger.*`).
 */
export function isTriggerStepType(type: string, category?: string): boolean {
  if (category === "trigger") return true;
  return (
    type.startsWith("trigger.") ||
    type === "core.webhook" ||
    type === "core.schedule" ||
    type === "core.brick_event" ||
    type.startsWith("core.trigger_") ||
    /^int:[^.]+\.trigger\./.test(type)
  );
}

/** The trigger kind a trigger step stands for: manual, queue, webhook or schedule by its type, else an event. */
export function triggerKindOfStep(type: string): "manual" | "queue" | "webhook" | "schedule" | "event" {
  if (type === "trigger.manual") return "manual";
  if (type === "trigger.queue") return "queue";
  if (type === "core.schedule" || type.includes("schedule") || type.includes("cron")) return "schedule";
  if (type === "core.webhook" || type.includes("webhook") || /^int:[^.]+\.trigger\./.test(type)) return "webhook";
  return "event";
}
