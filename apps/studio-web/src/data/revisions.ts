import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchRevisionDiff, revertProject } from "../api.ts";
import { refreshAfterOwnRevision } from "./timeline.ts";

// Story 8.7 (AD-7): revisions as server state, beside the timeline (src/data/timeline.ts). The semantic diff between two
// revisions (a row's own change, a compare, what a revert would change) comes from the existing diff endpoint, and a
// revert (Undo or Revert to this) goes through the existing revert endpoint. The server stays the authority: it makes
// the new revision, and refuses (CONFLICT) when someone changed the project since the person last looked.

/** `['p', projectId, 'revisions', 'diff', from, to]`. The diff between two revisions never changes, so it is kept. */
export function revisionDiffKey(projectId: string, from: number, to: number) {
  return ["p", projectId, "revisions", "diff", from, to] as const;
}

/** The semantic diff from revision `from` to revision `to`; idle while either is unknown or they are the same. */
export function useRevisionDiff(projectId: string, from: number | null, to: number | null) {
  return useQuery({
    queryKey: revisionDiffKey(projectId, from ?? -1, to ?? -1),
    queryFn: () => fetchRevisionDiff(projectId, from ?? 0, to ?? 0),
    enabled: Boolean(projectId) && from !== null && to !== null && from !== to,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export interface RevertRequest {
  /** The revision the project goes back to. */
  targetRevision: number;
  /** The latest revision the person saw; a later change makes the server refuse with CONFLICT. */
  baseRevision: number;
}

/** Undo or Revert to this: a new revision that puts the project back as it was at `targetRevision`. */
export function useRevert(projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: ["p", projectId, "revisions", "revert"],
    mutationFn: ({ targetRevision, baseRevision }: RevertRequest) => revertProject(projectId, targetRevision, baseRevision),
    // One refresh for the new revision, however its WebSocket frame and this answer interleave; a refusal changes nothing.
    onSuccess: (result) => refreshAfterOwnRevision(client, projectId, result.revision),
  });
}
