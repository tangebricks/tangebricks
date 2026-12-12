import { useCallback, useEffect, useState } from "react";
import { useStudioStore } from "./store.ts";
import { useLiveProjectSync } from "./useLiveProjectSync.ts";

export interface ProjectLoadState {
  /** "error" when the project's state could not be loaded; `retry` loads it again. */
  status: "loading" | "ok" | "error";
  retry: () => void;
}

/**
 * Loads the active project into the store and keeps it live: the project WebSocket plus its HTTP catch-up (state,
 * revisions, proposals and activity), and the proposals again whenever the revision moves. The shell calls it for the
 * project the route names (story 7.8), so a page reached by URL gets the same project data as one reached by a click.
 */
export function useProjectLoad(project: string | null | undefined): ProjectLoadState {
  const [reloadKey, setReloadKey] = useState(0);
  const [status, setStatus] = useState<ProjectLoadState["status"]>("loading");
  // Story 13.5 (audit P1-17): another project starts from loading, so the last project's failure never shows on it.
  const [statusOf, setStatusOf] = useState(project);
  if (statusOf !== project) {
    setStatusOf(project);
    setStatus("loading");
  }
  const onLoad = useCallback(({ ok }: { ok: boolean }) => setStatus(ok ? "ok" : "error"), []);
  useLiveProjectSync(true, { proposals: true, reloadKey, onLoad });
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const loadProjectProposals = useStudioStore((s) => s.loadProjectProposals);

  useEffect(() => {
    if (!project || typeof fetch !== "function") {
      return;
    }
    void loadProjectProposals();
  }, [project, currentRevision, loadProjectProposals]);

  const retry = useCallback(() => {
    setStatus("loading");
    setReloadKey((k) => k + 1);
  }, []);

  return { status, retry };
}
