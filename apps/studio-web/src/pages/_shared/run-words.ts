import { RUNS_COPY } from "../../copy/workflows.ts";
import type { Status } from "../../ui/tag.tsx";
import { statusFace } from "./status-map.ts";

// A run in words, shared by the pages that list runs: the Workflows page's runs drawer (story 9.8) and Monitor's Runs
// and Failing tabs (story 11.7): its status's tone, its trigger, and its age.

/** A run's status as a tag, from the shared status table (story 13.4): one Studio doesn't know reads "Unknown". */
export function runFace(status: string): { status: Status; word: string } {
  const face = statusFace("run", status);
  return { status: face.status, word: face.word };
}

/** A trigger type in words; an unknown one as the server names it. */
export function triggerWord(triggerType: string): string {
  return RUNS_COPY.trigger[triggerType] ?? triggerType;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Just now", "5 min ago", "3 h ago", "2 d ago". */
export function runAge(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return "Just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  return `${Math.floor(elapsed / DAY)} d ago`;
}
