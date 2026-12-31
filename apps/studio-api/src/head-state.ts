// Story 14.15: a project's blueprint as it is now, or a refusal that says it could not be read.
import type { ProjectStatePayload } from "./blueprint-do.ts";
import { projectStateUnavailable } from "./project-data-store.ts";

/** Throws PROJECT_STATE_UNAVAILABLE (503) when the blueprint does not answer or answers with an error. */
export async function readHeadState(stub: { fetch(url: string, init?: RequestInit): Promise<Response> }, project: string): Promise<ProjectStatePayload> {
  try {
    const res = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    if (!res.ok) throw new Error(`the blueprint answered ${res.status}`);
    return (await res.json()) as ProjectStatePayload;
  } catch (cause) {
    console.error(`the blueprint of ${project} could not be read:`, cause instanceof Error ? cause.message : cause);
    throw projectStateUnavailable();
  }
}
