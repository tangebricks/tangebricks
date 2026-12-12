import { useMemo } from "react";
import { useStudioStore } from "../store.ts";
import { computeStudioValidationIssues } from "../types.ts";
import type { StudioValidationIssue } from "../types.ts";

// Story 8.8 (AD-7): a project's readiness needs and validation issues, as one store selector. They are derived from the
// blueprint working copy (store.ts), which the project WebSocket keeps current, so there is no request of its own: the
// same list the environment chip and the issues list show, errors first. An `error` blocks a deploy.

/** Errors first (they block a deploy), then warnings, each group in the order the checks found them. */
export function sortIssues(issues: readonly StudioValidationIssue[]): StudioValidationIssue[] {
  return [...issues.filter((i) => i.severity === "error"), ...issues.filter((i) => i.severity !== "error")];
}

/** The project's readiness needs and validation issues, errors first. */
export function useReadinessIssues(): StudioValidationIssue[] {
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const secrets = useStudioStore((s) => s.secrets);
  const readiness = useStudioStore((s) => s.readiness);
  return useMemo(() => sortIssues(computeStudioValidationIssues(projectState, catalog, secrets, readiness)), [projectState, catalog, secrets, readiness]);
}
