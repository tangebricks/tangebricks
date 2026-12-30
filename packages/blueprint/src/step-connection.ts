import type { Catalog } from "@tangebricks/assembler";
import type { BlueprintState } from "./schema.ts";

// Story 14.33: which saved connection a workflow step names, as the runtime reads it (packages/runtime
// integration/connection-name.ts), so a missing one is reported before a run fails for it.

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The app of an app step (`int:slack.post_message` is slack); null for any other step. */
const appOfStep = (type: string): string | null => /^int:([^.]+)\./.exec(type)?.[1] ?? null;

interface Step {
  id: string;
  type: string;
  data?: Record<string, unknown> | undefined;
}

/** What a step's settings say about its connection (`connectionRef`, or `connection` on an app step); undefined for nothing. */
function connectionSetting(step: Omit<Step, "id">, catalog?: Pick<Catalog, "integrations">): unknown {
  const app = appOfStep(step.type);
  const operationId = app ? step.type.slice(`int:${app}.`.length) : "";
  const operation = app ? catalog?.integrations?.[app]?.manifest.operations.find((op) => op.operationId === operationId) : undefined;
  // An operation's own parameter called `connection` names no account.
  const ownParameter = (field: string) => operation?.params?.some((p) => p.name === field) || operation?.body?.fields?.some((f) => f.name === field);
  return (app ? ["connectionRef", "connection"] : ["connectionRef"])
    .filter((field) => !ownParameter(field))
    .map((field) => step.data?.[field])
    .find((value) => value !== undefined && value !== null && !(typeof value === "string" && !value.trim()));
}

/**
 * The project connection a step's settings name. Null when they name none: nothing set, only the app, a workspace's own
 * connection, or an expression, whose value is known only in a run.
 */
export function stepConnectionName(step: Omit<Step, "id">, catalog?: Pick<Catalog, "integrations">): string | null {
  const value = connectionSetting(step, catalog);
  let name = text(value);
  if (typeof value === "object" && value !== null) {
    const ref = value as Record<string, unknown>;
    if (ref.scope === "workspace") return null;
    name = text(ref.ref) || text(ref.id) || text(ref.name);
  }
  if (!name || name.includes("{{") || name.toLowerCase() === appOfStep(step.type)?.toLowerCase()) return null;
  return name.startsWith("project:") ? name.slice("project:".length) : name;
}

/** The key bound to an app step (Studio's step settings bind one), when the step's settings say nothing about its connection. */
export function boundStepConnection(state: Pick<BlueprintState, "secretRefs">, step: Step, catalog?: Pick<Catalog, "integrations">): string | null {
  if (!appOfStep(step.type) || connectionSetting(step, catalog) !== undefined) return null;
  const kinds: readonly string[] = ["connection", "node"];
  return state.secretRefs?.find((s) => kinds.includes(s.targetKind) && s.targetId === step.id)?.ref ?? null;
}
