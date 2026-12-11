import { useStudioStore } from "../store.ts";
import type { BlueprintState } from "../types.ts";

// Story 13.5 (audit P1-17): the store holds one project's state at a time, and after a switch it still holds the last
// project's until the new one loads. A phone page reads the project of its URL through this hook, so it shows its
// loading state in that gap, never the previous project's bricks, workflows or revision.

export interface PhoneProject {
  /** The URL's project state, or null until it is the one in the store. */
  state: BlueprintState | null;
  /** That project's latest revision, or null while its state is not loaded. */
  revision: number | null;
}

export function usePhoneProject(project: string): PhoneProject {
  const state = useStudioStore((s) => (s.projectState?.project === project ? s.projectState : null));
  const revision = useStudioStore((s) => (s.projectState?.project === project ? s.currentRevision : null));
  return { state, revision };
}
