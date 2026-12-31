// Story 14.33: the connection each app step of a project uses. A key picked in a step's settings is bound to the step
// (secretRefs), not written into its data, so a run is told of it here: without that, a step would use whichever account of
// the app was saved last. The same names tell the readiness list which steps ask for a connection that is not saved.
import type { Catalog } from "@tangebricks/assembler";
import { boundStepConnection, catalogForState, isSharedStepId, stepConnectionName } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import type { D1Like } from "@tangebricks/sdk";
import { ensureStudioD1Schema } from "./blueprint-do.ts";

type State = Partial<Pick<BlueprintState, "secretRefs" | "workflows" | "integrations">> | null | undefined;
type StepLike = { id: string; type: string; data?: unknown };
type InWorkflow = StepLike & { workflowId: string };

const dataOf = (step: StepLike) => (step.data as Record<string, unknown> | undefined) ?? {};
const catalogOf = (state: State, catalog: Catalog) => catalogForState(catalog, state ?? {});
const boundTo = (state: State, step: InWorkflow, catalog: Catalog) =>
  boundStepConnection(
    { secretRefs: state?.secretRefs ?? [], workflows: state?.workflows ?? [] },
    { id: step.id, workflowId: step.workflowId, type: step.type, data: dataOf(step) },
    catalog,
  );

/** A run's steps as the runtime gets them: an app step's bound key is the connection it names. */
export function stepsForRun(
  state: State,
  workflowId: string,
  steps: readonly StepLike[] | undefined,
  catalog: Catalog,
): Array<{ id: string; type: string; data: Record<string, unknown> }> {
  const known = catalogOf(state, catalog);
  return (steps ?? []).map((step) => {
    const bound = boundTo(state, { ...step, workflowId }, known);
    return { id: step.id, type: step.type, data: bound ? { ...dataOf(step), connectionRef: bound } : dataOf(step) };
  });
}

interface Need {
  code: string;
  path?: string;
  message: string;
  suggestedFix?: string;
}

interface NamedStep {
  ref: string;
  path: string;
  workflowId: string;
  stepId: string;
  /** The step's app; null for a step that is no app step. */
  app: string | null;
}

/** Why an app step can't use the connection it names, as a run would find it; null when it can. */
function whyUnusable(app: string, row: { app: string; production: number } | undefined): string | null {
  if (!row) return "which is not saved in this project";
  if ((/^int:([^.]+)\./.exec(row.app)?.[1] ?? row.app) !== app) return `which is saved for "${row.app}", not for ${app}`;
  return row.production ? "which is saved for production only, so it fails in every run in Studio" : null;
}

/**
 * The project's needs with its saved connections counted: a step whose connection is saved needs nothing, and an app step
 * whose connection it can't use is named with the reason, also when only a binding to a deleted key is left.
 */
export async function needsWithSavedConnections<N extends Need>(
  db: D1Like,
  project: string,
  state: State,
  needs: readonly N[],
  catalog: Catalog,
): Promise<Array<N | Need>> {
  const known = catalogOf(state, catalog);
  const steps: NamedStep[] = [];
  const shared: Need[] = [];
  for (const wf of state?.workflows ?? []) {
    for (const step of wf.nodes ?? []) {
      const ref = stepConnectionName({ type: step.type, data: dataOf(step) }, known) ?? boundTo(state, { ...step, workflowId: wf.id }, known);
      const app = /^int:([^.]+)\./.exec(step.type)?.[1] ?? null;
      const path = `workflows.${wf.id}.nodes.${step.id}.data.connectionRef`;
      // Its settings name none, and a key is bound to the id for a step of another workflow, or without saying which.
      const alone = { secretRefs: (state?.secretRefs ?? []).map((s) => ({ ...s, workflowId: undefined })) };
      const unclear = !ref && isSharedStepId(state?.workflows, step.id) && boundStepConnection(alone, { ...step, data: dataOf(step) }, known);
      if (unclear) {
        shared.push({
          code: "UNBOUND_CONNECTION",
          path,
          message: `workflow "${wf.id}" node "${step.id}" has the same id as a step of another workflow, so the key bound to that id is not used`,
          suggestedFix: "Choose the connection again in the step's settings",
        });
      }
      if (ref) steps.push({ ref, path, workflowId: wf.id, stepId: step.id, app });
    }
  }
  if (steps.length === 0) return [...needs, ...shared];
  await ensureStudioD1Schema(db);
  const [vault, metadata, live] = await db.batch([
    db.prepare("SELECT ref FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'").bind(project),
    db.prepare("SELECT ref FROM studio_connections_metadata WHERE project_id = ? AND status = 'connected'").bind(project),
    db.prepare("SELECT ref, app, env_name = 'production' AS production FROM px_connections WHERE project_id = ?").bind(project),
  ]);
  const usable = new Set([...(vault?.results ?? []), ...(metadata?.results ?? [])].map((row) => (row as { ref: string }).ref));
  const rows = new Map(((live?.results ?? []) as Array<{ ref: string; app: string; production: number }>).map((row) => [row.ref, row]));
  const byPath = new Map(steps.map((step) => [step.path, step]));
  const kept = needs.filter((need) => need.code !== "UNBOUND_CONNECTION" || !usable.has(byPath.get(need.path ?? "")?.ref ?? ""));
  const listed = new Set(kept.map((need) => need.path));
  const failing = steps.flatMap((step): Need[] => {
    const why = step.app && !listed.has(step.path) ? whyUnusable(step.app, rows.get(step.ref)) : null;
    if (!why) return [];
    return [
      {
        code: "UNBOUND_CONNECTION",
        path: step.path,
        message: `workflow "${step.workflowId}" node "${step.stepId}" uses the connection "${step.ref}", ${why}`,
        suggestedFix: `Add connection "${step.ref}" for ${step.app} in Connections, or choose another one for the step`,
      },
    ];
  });
  return [...kept, ...failing, ...shared];
}
