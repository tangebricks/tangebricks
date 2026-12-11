import { RUNS_COPY } from "../../copy/workflows.ts";
import type { Status } from "../../ui/tag.tsx";
import { statusFace } from "./status-map.ts";

// A run in words, shared by the pages that list runs: the Workflows page's runs drawer (story 9.8) and Monitor's Runs
// and Failing tabs (story 11.7): its status's tone and its trigger (its age is copy/time.ts's, story 13.7).

/** A run's status as a tag, from the shared status table (story 13.4): one Studio doesn't know reads "Unknown". */
export function runFace(status: string): { status: Status; word: string } {
  const face = statusFace("run", status);
  return { status: face.status, word: face.word };
}

/** A trigger type in words; an unknown one as the server names it. */
export function triggerWord(triggerType: string): string {
  return RUNS_COPY.trigger[triggerType] ?? triggerType;
}
