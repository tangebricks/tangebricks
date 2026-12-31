import type { BlueprintState } from "./schema.ts";

// Story 14.33: which saved connection a workflow step names, as the runtime reads it (packages/runtime
// integration/connection-name.ts), so a missing one is reported before a run fails for it.

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The app of an app step (`int:slack.post_message` is slack); null for any other step. */
const appOfStep = (type: string): string | null => /^int:([^.]+)\./.exec(type)?.[1] ?? null;

type Named = ReadonlyArray<{ name: string }> | undefined;
/** What is read of the integrations known here: a catalog's, or a project's imported ones. */
interface KnownIntegrations {
  integrations?:
    | Readonly<Record<string, { manifest: { operations: ReadonlyArray<{ operationId: string; params?: Named; body?: { fields?: Named } | undefined }> } }>>
    | undefined;
}

interface Step {
  id: string;
  /** The workflow the step is in: which one is meant when two have a step of this id. */
  workflowId?: string | undefined;
  type: string;
  data?: Record<string, unknown> | undefined;
}

/** What a step's settings say about its connection (`connectionRef`, or `connection` on an app step); undefined for nothing. */
function connectionSetting(step: Omit<Step, "id" | "workflowId">, catalog?: KnownIntegrations): unknown {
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
export function stepConnectionName(step: Omit<Step, "id" | "workflowId">, catalog?: KnownIntegrations): string | null {
  const value = connectionSetting(step, catalog);
  const isAppName = (n: string) => n.replace(/^project:/, "").toLowerCase() === appOfStep(step.type)?.toLowerCase();
  let name = text(value);
  if (typeof value === "object" && value !== null) {
    const ref = value as Record<string, unknown>;
    if (ref.scope === "workspace") return null;
    name = text(ref.ref) || text(ref.id) || text(ref.name);
  }
  if (!name || name.includes("{{") || isAppName(name)) return null;
  return name.replace(/^project:/, "");
}

/** The names Studio's step settings bind a picked key under. */
const PICKED_KEY_NAMES = ["AUTHORIZATION_BEARER", "WEBHOOK_SIGNING_SECRET"];

type StepIds = ReadonlyArray<{ id: string; nodes?: ReadonlyArray<{ id: string }> }>;

/**
 * The binding of a key to a step: one that names the step's workflow first, then one that names none, and of those the key
 * picked in the step's settings before any other. When two workflows have a step of the id, a binding that names no workflow is
 * used by neither.
 */
export function stepBinding<S extends { ref: string; targetKind: string; targetId: string; secretName: string; workflowId?: string | undefined }>(
  secretRefs: readonly S[] | undefined,
  step: { id: string; workflowId?: string | undefined },
  workflows?: StepIds,
): S | undefined {
  const having = (workflows ?? []).filter((wf) => wf.nodes?.some((n) => n.id === step.id)).map((wf) => wf.id);
  const workflowId = step.workflowId ?? (having.length === 1 ? having[0] : undefined);
  if (workflows && step.workflowId !== undefined && !having.includes(step.workflowId)) return undefined;
  const own = (secretRefs ?? []).filter((s) => (s.targetKind === "connection" || s.targetKind === "node") && s.targetId === step.id);
  const named = own.filter((s) => s.workflowId !== undefined && s.workflowId === workflowId);
  const unnamed = having.length > 1 ? [] : own.filter((s) => s.workflowId === undefined);
  const picked = (list: S[]) => list.find((s) => PICKED_KEY_NAMES.includes(s.secretName)) ?? list[0];
  return picked(named) ?? picked(unnamed);
}

/** Whether more than one workflow has a step of this id: a key bound to the id without its workflow is then used by none. */
export function isSharedStepId(workflows: StepIds | undefined, stepId: string): boolean {
  return (workflows ?? []).filter((wf) => wf.nodes?.some((n) => n.id === stepId)).length > 1;
}

type Keys = { secretRefs: BlueprintState["secretRefs"]; workflows?: StepIds };

/** The key bound to an app step (Studio's step settings bind one), when the step's settings say nothing about its connection. */
export function boundStepConnection(state: Keys, step: Step, catalog?: KnownIntegrations): string | null {
  if (!appOfStep(step.type) || connectionSetting(step, catalog) !== undefined) return null;
  return stepBinding(state.secretRefs, step, state.workflows)?.ref ?? null;
}

/** The key a step uses, as its settings show it: for an app step the connection it names before a bound one. */
export function stepKey(state: Keys, step: Step, catalog?: KnownIntegrations): string | null {
  if (!appOfStep(step.type)) return stepBinding(state.secretRefs, step, state.workflows)?.ref ?? null;
  return stepConnectionName(step, catalog) ?? boundStepConnection(state, step, catalog);
}
