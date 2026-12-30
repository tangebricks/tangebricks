// Story 14.33: the connection each app step of a project uses. A key picked in a step's settings is bound to the step
// (secretRefs), not written into its data, so a run is told of it here: without that, a step would use whichever account of
// the app was saved last. The same names tell the readiness list which steps ask for a connection that is not saved.
import type { Catalog } from "@tangebricks/assembler";
import { boundStepConnection, catalogForState, stepConnectionName } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import type { D1Like } from "@tangebricks/sdk";
import { ensureStudioD1Schema } from "./blueprint-do.ts";

type State = Partial<Pick<BlueprintState, "secretRefs" | "workflows" | "integrations">> | null | undefined;
type StepLike = { id: string; type: string; data?: unknown };

const dataOf = (step: StepLike) => (step.data as Record<string, unknown> | undefined) ?? {};
const catalogOf = (state: State, catalog: Catalog) => catalogForState(catalog, state ?? {});
const boundTo = (state: State, step: StepLike, catalog: Catalog) =>
  boundStepConnection({ secretRefs: state?.secretRefs ?? [] }, { id: step.id, type: step.type, data: dataOf(step) }, catalog);

/** A run's steps as the runtime gets them: an app step's bound key is the connection it names. */
export function stepsForRun(
  state: State,
  steps: readonly StepLike[] | undefined,
  catalog: Catalog,
): Array<{ id: string; type: string; data: Record<string, unknown> }> {
  const known = catalogOf(state, catalog);
  return (steps ?? []).map((step) => {
    const bound = boundTo(state, step, known);
    return { id: step.id, type: step.type, data: bound ? { ...dataOf(step), connectionRef: bound } : dataOf(step) };
  });
}

interface Need {
  code: string;
  path?: string;
  message: string;
  suggestedFix?: string;
}

/**
 * The project's needs with its saved connections counted: a step whose connection is saved needs nothing, and an app step
 * whose connection is not saved is named, also when only a binding to a deleted key is left.
 */
export async function needsWithSavedConnections<N extends Need>(
  db: D1Like,
  project: string,
  state: State,
  needs: readonly N[],
  catalog: Catalog,
): Promise<Array<N | Need>> {
  const known = catalogOf(state, catalog);
  const named = new Map<string, { ref: string; need: Need; appStep: boolean }>();
  for (const wf of state?.workflows ?? []) {
    for (const step of wf.nodes ?? []) {
      const ref = stepConnectionName({ type: step.type, data: dataOf(step) }, known) ?? boundTo(state, step, known);
      if (!ref) continue;
      const path = `workflows.${wf.id}.nodes.${step.id}.data.connectionRef`;
      named.set(path, {
        ref,
        appStep: step.type.startsWith("int:"),
        need: {
          code: "UNBOUND_CONNECTION",
          path,
          message: `workflow "${wf.id}" node "${step.id}" uses the connection "${ref}", which is not saved in this project, so the step will fail`,
          suggestedFix: `Add connection "${ref}" in Connections, or choose another one for the step`,
        },
      });
    }
  }
  if (named.size === 0) return [...needs];
  await ensureStudioD1Schema(db);
  const rows = await db.batch([
    db.prepare("SELECT ref, status = 'valid' AS usable FROM studio_secret_vault WHERE project_id = ?").bind(project),
    db.prepare("SELECT ref, status = 'connected' AS usable FROM studio_connections_metadata WHERE project_id = ?").bind(project),
  ]);
  const saved = new Set<string>();
  const usable = new Set<string>();
  for (const row of rows.flatMap((r) => (r.results ?? []) as Array<{ ref: string; usable: number }>)) {
    saved.add(row.ref);
    if (row.usable) usable.add(row.ref);
  }
  const kept = needs.filter((need) => need.code !== "UNBOUND_CONNECTION" || !usable.has(named.get(need.path ?? "")?.ref ?? ""));
  const listed = new Set(kept.map((need) => need.path));
  const missing = [...named.values()].filter((step) => step.appStep && !saved.has(step.ref) && !listed.has(step.need.path)).map((step) => step.need);
  return [...kept, ...missing];
}
