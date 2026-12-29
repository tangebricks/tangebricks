// Issue #218: a project's Blueprint Durable Object, by project name.
import type { StudioApiEnv } from "./blueprint-do.ts";

export function getBlueprintStub(env: StudioApiEnv, project: string): DurableObjectStub {
  const id = env.BLUEPRINT_DO.idFromName(project);
  return env.BLUEPRINT_DO.get(id);
}
