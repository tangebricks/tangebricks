import { useCallback, useRef, useState } from "react";
import { StudioApiError, createOrgProject, renameProject } from "../api.ts";
import { useStudioStore } from "../store.ts";

// Story 13.2 (AD-7, AD-10): New project's create. `POST /api/orgs/:orgId/projects` with the slug made from the name, then
// the name itself saved as the project's display name (`PATCH /api/projects/:project`) when it reads differently from
// the slug. The new project joins the store's list (session.ts loaded it) and opens. A name that couldn't be saved
// leaves the project created under its slug; the caller says so. Not a react-query mutation: the shell is rendered
// without a query client in some unit tests, and nothing here is cached.

export interface CreatedProject {
  project: string;
  /** False when the project was created but its display name couldn't be saved. */
  nameSaved: boolean;
}

function coded(error: unknown): StudioApiError {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "The project wasn't created");
}

export function useCreateProject() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<StudioApiError | null>(null);
  const busy = useRef(false);

  const create = useCallback(async (orgId: string, slug: string, name: string): Promise<CreatedProject | null> => {
    if (busy.current) return null;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      const created = await createOrgProject(orgId, slug);
      let displayName: string | null = null;
      let nameSaved = true;
      if (name.trim() !== created.project) {
        try {
          displayName = (await renameProject(created.project, name.trim())).displayName;
        } catch {
          nameSaved = false;
        }
      }
      const store = useStudioStore.getState();
      const summary = {
        project: created.project,
        orgId,
        revision: created.revision,
        semanticHash: "initial",
        updatedAt: new Date().toISOString(),
        ...(displayName ? { displayName } : {}),
      };
      store.setProjects([...store.projects.filter((p) => p.project !== created.project), summary], created.project);
      store.setProjectData({ project: created.project, revision: created.revision, state: created.state, readiness: created.readiness });
      return { project: created.project, nameSaved };
    } catch (thrown) {
      setError(coded(thrown));
      return null;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }, []);

  const reset = useCallback(() => setError(null), []);
  return { create, pending, error, reset };
}
