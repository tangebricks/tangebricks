import { useMutation } from "@tanstack/react-query";
import { StudioApiError, deleteProject, renameProject } from "../api.ts";
import { useStudioStore } from "../store.ts";

// Story 11.17 (AD-7): renaming a project, `PATCH /api/projects/:project` (Settings, Project). The project list lives in
// the store (session.ts loads it), so a rename writes the server's answer into that list: the switcher shows the new
// name at once, and a reload reads the same name from the server.

/** A failure without a code (the request never reached Studio) becomes REQUEST_FAILED, so copy words it (AD-10). */
function coded(error: unknown): StudioApiError {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "Failed to rename the project");
}

export function useRenameProject(project: string) {
  return useMutation({
    mutationKey: ["p", project, "rename"],
    mutationFn: async (displayName: string) => {
      try {
        return await renameProject(project, displayName);
      } catch (error) {
        throw coded(error);
      }
    },
    onSuccess: (saved) => {
      useStudioStore.setState((state) => ({
        projects: state.projects.map((p) => (p.project === saved.project ? { ...p, displayName: saved.displayName } : p)),
      }));
    },
  });
}

/**
 * Story 11.18: deleting a project, `DELETE /api/projects/:project` (Settings, Danger zone), with the slug as typed. The
 * caller opens the org's project list first and then drops the project from the store's list (forgetProject): dropped
 * while its page is still shown, the page would turn into "Project not found" before Studio leaves it.
 */
export function useDeleteProject(project: string) {
  return useMutation({
    mutationKey: ["p", project, "delete"],
    mutationFn: async (typed: string) => {
      try {
        return await deleteProject(project, typed);
      } catch (error) {
        throw coded(error);
      }
    },
  });
}

/** Story 11.18: drops a deleted project from the store's project list (the switcher and the org's project list). */
export function forgetProject(project: string): void {
  useStudioStore.setState((state) => ({ projects: state.projects.filter((p) => p.project !== project) }));
}
