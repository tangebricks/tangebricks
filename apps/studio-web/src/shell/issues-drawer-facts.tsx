import type { ReactNode } from "react";
import { useSecrets } from "../data/secrets.ts";

// Story 11.21 (review): what the shell's issues drawer may say. Its checks read the project's blueprint and, for the
// secret checks, the project's saved secrets; a check whose data has not loaded has not run. The drawer says "nothing
// to fix" only when both loaded for the project shown now, says which check is still running or could not run
// otherwise, and never reports a previous project's blueprint as this one's.

export type CheckState = "loading" | "ok" | "error";

/** The blueprint check: ok only when the store holds the state of the project shown now. */
export function projectCheckState(input: {
  activeProjectId: string | null;
  loadedProject: string | null | undefined;
  loadStatus: "loading" | "ok" | "error";
}): CheckState {
  if (input.loadStatus === "error") return "error";
  if (!input.activeProjectId || input.loadedProject !== input.activeProjectId) return "loading";
  return "ok";
}

export interface IssuesDrawerFacts {
  title: string;
  /** Whether the issues found may be listed (they are the shown project's). */
  listIssues: boolean;
  /** A line about the checks: still running, could not run, or nothing to fix; null when the issues say it all. */
  status: string | null;
}

export function issuesDrawerFacts(input: { project: CheckState; secrets: CheckState; issueCount: number; revision: number }): IssuesDrawerFacts {
  const { project, secrets, issueCount, revision } = input;
  if (project === "error") {
    return { title: "Readiness checks", listIssues: false, status: "The project could not be loaded, so its checks could not run." };
  }
  if (project === "loading") {
    return { title: "Readiness checks", listIssues: false, status: "The project is still loading; its checks run once it has loaded." };
  }
  const title = `Readiness checks: ${issueCount} ${issueCount === 1 ? "issue" : "issues"}`;
  if (secrets === "error") {
    return { title, listIssues: true, status: "The secrets could not be loaded, so the secret checks could not run." };
  }
  if (secrets === "loading") return { title, listIssues: true, status: "The secret checks are still running." };
  return { title, listIssues: true, status: issueCount === 0 ? `Studio's checks found nothing to fix in revision r${revision}.` : null };
}

/** The secrets list's state for the drawer, through the query the Connections page uses (it also feeds the checks). */
export function SecretsCheckState({ projectId, children }: { projectId: string | null; children: (secrets: CheckState) => ReactNode }) {
  const query = useSecrets(projectId);
  return <>{children(query.isError ? "error" : query.isSuccess ? "ok" : "loading")}</>;
}
