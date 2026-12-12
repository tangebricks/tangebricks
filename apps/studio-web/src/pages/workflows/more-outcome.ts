import { errorText } from "../../copy/errors.ts";

// Story 9.9: what a More action's write answered, and the one sentence the More alert shows for a failure (AD-10).

export type CommitOutcome = { ok: true } | { ok: false; error: string; code?: string; stale?: true };

/** The alert's sentence and Details for a failed write: the copy module's words for its code, else the store's sentence. */
export function outcomeProblem(outcome: CommitOutcome): { text: string; details?: string } | null {
  if (outcome.ok) return null;
  if (outcome.code) return { text: errorText(outcome.code), details: `${outcome.code}: ${outcome.error}` };
  return { text: outcome.error };
}
