// Story 14.15: what a project's blueprint answers to a read, or a refusal that says it could not be read.
import type { ProjectStatePayload } from "./blueprint-do.ts";
import { projectStateUnavailable } from "./project-data-store.ts";

type Stub = { fetch(url: string, init?: RequestInit): Promise<Response> };

/**
 * The blueprint's answer to a read: what was asked for, or why there is none (4xx, as a revision that is not kept). Throws
 * PROJECT_STATE_UNAVAILABLE (503) when it does not answer or answers with anything else. What is undefined is not sent.
 */
export async function askBlueprint<T = Record<string, unknown>>(
  stub: Stub,
  project: string,
  path: string,
  query: Record<string, string | undefined> = {},
): Promise<{ status: number; body: T }> {
  try {
    const asked = Object.entries({ project, ...query }).filter((entry): entry is [string, string] => entry[1] !== undefined);
    const res = await stub.fetch(`http://blueprint-do${path}?${new URLSearchParams(asked)}`, { method: "GET" });
    if (!res.ok && !(res.status >= 400 && res.status < 500)) throw new Error(`the blueprint answered ${res.status}`);
    return { status: res.status, body: (await res.json()) as T };
  } catch (cause) {
    console.error(`the blueprint of ${project} could not be read:`, cause instanceof Error ? cause.message : cause);
    throw projectStateUnavailable();
  }
}

/** The blueprint as it is now. Throws PROJECT_STATE_UNAVAILABLE (503) when it does not answer or answers with an error. */
export async function readHeadState(stub: Stub, project: string): Promise<ProjectStatePayload> {
  const { status, body } = await askBlueprint<ProjectStatePayload>(stub, project, "/state");
  if (status === 200) return body;
  console.error(`the blueprint of ${project} could not be read: it answered ${status}`);
  throw projectStateUnavailable();
}

/** The same; null for a project whose blueprint was never written. */
export async function readProject(stub: Stub, project: string): Promise<ProjectStatePayload | null> {
  const head = await readHeadState(stub, project);
  return head.revision === 0 && !head.exists ? null : head;
}

/** The same for one revision; null when it is not kept. */
export async function readRevision(stub: Stub, project: string, revision: number): Promise<ProjectStatePayload | null> {
  const { status, body } = await askBlueprint<ProjectStatePayload>(stub, project, "/state", { revision: String(revision) });
  return status === 200 ? body : null;
}
