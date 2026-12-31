// Story 14.15: a project's blueprint as it is now, or a refusal that says it could not be read.
import type { ProjectStatePayload } from "./blueprint-do.ts";
import { projectStateUnavailable } from "./project-data-store.ts";

type Stub = { fetch(url: string, init?: RequestInit): Promise<Response> };

/** The answer's blueprint, null for a revision that is not kept; throws PROJECT_STATE_UNAVAILABLE (503) for anything else. */
async function read(stub: Stub, project: string, revision?: number): Promise<ProjectStatePayload | null> {
  try {
    const at = revision === undefined ? "" : `&revision=${revision}`;
    const res = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}${at}`, { method: "GET" });
    if (revision !== undefined && res.status >= 400 && res.status < 500) return null;
    if (!res.ok) throw new Error(`the blueprint answered ${res.status}`);
    return (await res.json()) as ProjectStatePayload;
  } catch (cause) {
    console.error(`the blueprint of ${project} could not be read:`, cause instanceof Error ? cause.message : cause);
    throw projectStateUnavailable();
  }
}

/** Throws PROJECT_STATE_UNAVAILABLE (503) when the blueprint does not answer or answers with an error. */
export const readHeadState = async (stub: Stub, project: string): Promise<ProjectStatePayload> => (await read(stub, project))!;

/** The same for one revision; null when it is not kept. */
export const readRevision = (stub: Stub, project: string, revision: number): Promise<ProjectStatePayload | null> => read(stub, project, revision);
