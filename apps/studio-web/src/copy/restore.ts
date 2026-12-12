import { absoluteTime, relativeAge } from "./time.ts";

// Story 6.4 (moved here in story 8.5 from the rollback dialog, so the rollback sheet (story 11.5) and the Inbox's approval request share it).

/**
 * Story 6.4 review: a restore point's time for people ("14:02 UTC on 30 Nov 2026"), how long ago that is now, and the
 * loss-window sentence, worked out when shown (the dialog and the pending approval), never copied from an older answer.
 * Story 13.7: the time and the age are said as everywhere else (copy/time.ts).
 */
export function describeRestoreWindow(takenAt: string, now: number = Date.now()): { when: string; ago: string; sentence: string } {
  const when = absoluteTime(takenAt);
  if (!when)
    return { when: "an unknown time", ago: "time unknown", sentence: "Restoring data loses every write made since the restore point, whose time is unknown." };
  const ago = relativeAge(takenAt, now);
  return { when, ago, sentence: `Restoring data loses every write made since ${when} (${ago}).` };
}
