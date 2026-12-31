// Story 14.33: the connection each app step of a project uses. A key picked in a step's settings is bound to the step
// (secretRefs), not written into its data, so a run is told of it here: without that, a step would use whichever account of
// the app was saved last. The same names tell the readiness list which steps ask for a connection that is not saved.
import type { Catalog } from "@tangebricks/assembler";
import { boundStepConnection, catalogForState, isSharedStepId, stepConnectionName } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import type { D1Like } from "@tangebricks/sdk";
import { fitsAddress, otherAddress } from "@tangebricks/runtime";
import { ensureStudioD1Schema } from "./blueprint-do.ts";
import { appOfKey, fillKeyAddresses } from "./key-addresses.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";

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

interface LiveRow {
  ref: string;
  app: string;
  production: number;
  workspace_id: string;
  saved_for: string | null;
}

/** Why a saved key is not used for the project's API of that name (story 14.48); null when it is, and for an app of the catalog. */
export function savedForOther(state: State, row: { ref: string; app: string; saved_for: string | null }, catalog: Catalog): string | null {
  const app = appOfKey(row.app);
  const shipped = catalog.integrations?.[app]?.manifest;
  const manifest = shipped ?? state?.integrations?.[app]?.manifest;
  if (!manifest || manifest.auth.type === "none") return null;
  const use = { app, imported: !shipped, baseUrl: manifest.baseUrl, allowedHosts: manifest.allowedHosts };
  return fitsAddress(row.saved_for, use) ? null : otherAddress(row.ref, row.saved_for, use);
}

/** Why an app step can't use the connection it names, as a run would find it; null when it can. */
function whyUnusable(app: string, row: LiveRow | undefined): string | null {
  if (!row) return "which is not saved in this project";
  if ((/^int:([^.]+)\./.exec(row.app)?.[1] ?? row.app) !== app) return `which is saved for "${row.app}", not for ${app}`;
  return row.production ? "which is saved for production only, so it fails in every run in Studio" : null;
}

/**
 * The project's needs with its saved connections counted: a step whose connection is saved needs nothing, and an app step
 * whose connection it can't use is named with the reason, also when only a binding to a deleted key is left.
 */
export async function needsWithSavedConnections<N extends Need>(
  env: StudioApiEnv,
  project: string,
  state: State,
  needs: readonly N[],
  catalog: Catalog,
): Promise<Array<N | Need>> {
  const db: D1Like = env.STUDIO_DB;
  const known = catalogOf(state, catalog);
  const steps: NamedStep[] = [];
  /** Steps of an imported API that name no connection: they use the one saved last for it. */
  const unnamed: Array<Omit<NamedStep, "ref"> & { app: string }> = [];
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
      else if (app && state?.integrations?.[app]) unnamed.push({ path, workflowId: wf.id, stepId: step.id, app });
    }
  }
  if (steps.length === 0 && unnamed.length === 0) return [...needs, ...shared];
  await ensureStudioD1Schema(db);
  const [vault, metadata, live] = await db.batch([
    db.prepare("SELECT ref FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'").bind(project),
    db.prepare("SELECT ref FROM studio_connections_metadata WHERE project_id = ? AND status = 'connected'").bind(project),
    db
      .prepare(
        "SELECT ref, app, env_name = 'production' AS production, workspace_id, saved_for FROM px_connections WHERE project_id = ? ORDER BY updated_at DESC",
      )
      .bind(project),
  ]);
  const usable = new Set([...(vault?.results ?? []), ...(metadata?.results ?? [])].map((row) => (row as { ref: string }).ref));
  const liveRows = (live?.results ?? []) as unknown as LiveRow[];
  await fillKeyAddresses(env, db, project, liveRows);
  const rows = new Map(liveRows.map((row) => [row.ref, row]));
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
  const failed = new Set(failing.map((need) => need.path));
  // As the runtime picks it: one called like the app, then the one saved last. A run's own workspace is not known here, so the
  // shared ones count first.
  const lastOf = (app: string) => {
    const ofApp = liveRows.filter((row) => row.app === app && !row.production);
    return ofApp.find((row) => row.ref === app) ?? ofApp.find((row) => row.workspace_id === "default") ?? ofApp[0];
  };
  const moved = [...steps.map((step) => ({ step, row: rows.get(step.ref) })), ...unnamed.map((step) => ({ step, row: lastOf(step.app) }))].flatMap(
    ({ step, row }): Need[] => {
      const why = row && step.app && !failed.has(step.path) ? savedForOther(state, row, catalog) : null;
      if (!why) return [];
      return [
        {
          code: "CONNECTION_ADDRESS_CHANGED",
          path: step.path,
          message: `workflow "${step.workflowId}" node "${step.stepId}": ${why}`,
          suggestedFix: `Save the key for ${step.app} again in Connections, if you trust the new address`,
        },
      ];
    },
  );
  return [...kept, ...failing, ...moved, ...shared];
}
