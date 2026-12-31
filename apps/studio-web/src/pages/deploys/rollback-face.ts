import type { RollbackReviewPayload } from "../../api.ts";
import { ROLLBACK_SHEET_COPY as COPY } from "../../copy/deploys.ts";
import { typedNameReason } from "../../ui/dialog.tsx";

// Story 11.5: what the rollback sheet shows, worked out from its state (pure, so the unit tests read it directly).

export interface RollbackConfirmState {
  /** The role helper's reason, when the role can't roll back. */
  roleReason: string | null;
  /** A rollback of this environment to another deploy is running (started from a sheet closed since). */
  otherRunning?: boolean;
  /** The dry run's answer for what the sheet shows is not here yet (a first load, or one again after a change). */
  dryRunPending: boolean;
  dryRunFailed: boolean;
  /** A rollback of this environment is running (this sheet's or one closed since). */
  running: boolean;
  /** The last rollback failed or was refused: the dry run runs again first. */
  failed: boolean;
  review: RollbackReviewPayload | null;
  /** Majors still refused, not yet acknowledged. */
  pendingMajors: number;
  /** Why the timed jobs that would start hold the confirm (story 14.54). */
  timedJobsReason?: string | null;
  restoreData: boolean;
  typed: string;
  envName: string;
}

/** Whether the data restore is offered (a restore point the server can go back to). */
export function restoreOffered(review: RollbackReviewPayload | null): boolean {
  return review?.dataRestore?.available === true;
}

/**
 * Why the confirm can't run, or null when it can. The order is the order a person fixes things in: the role, a request
 * in flight, a failure, a refused target, majors, then the data choice and its typed name.
 */
export function rollbackBlockedReason(state: RollbackConfirmState): string | null {
  if (state.roleReason) return state.roleReason;
  if (state.otherRunning) return COPY.otherRunningReason;
  if (state.running) return COPY.reasons.running;
  if (state.failed) return COPY.reasons.failed;
  if (state.dryRunFailed) return COPY.reasons.dryRunFailed;
  if (state.dryRunPending) return COPY.reasons.loading;
  if (state.review?.schema.rollbackAllowed === false) return COPY.reasons.refused;
  if (state.pendingMajors > 0) return COPY.reasons.majors;
  if (state.restoreData && restoreOffered(state.review)) return typedNameReason(state.envName, state.typed) ?? state.timedJobsReason ?? null;
  if (state.review?.schema.codeOnlyAllowed === false) return restoreOffered(state.review) ? COPY.reasons.codeOnlyRefused : COPY.reasons.noWayBack;
  return state.timedJobsReason ?? null;
}
