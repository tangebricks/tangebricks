// The evidence of a live run, written after its teardown: checked for secrets in memory, then the integrity record.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findSecrets } from "../../packages/deploy/src/provisioner/index.ts";
import { recordLiveIntegrity } from "./live-evidence.ts";
import { LiveProofRefusal } from "./live-studio.ts";
import type { CallLine } from "./live-studio.ts";
import { redactWorkersDevSubdomains } from "./redact-subdomain.ts";

export interface LiveRunResult {
  commandStartedAt: string;
  completed: boolean;
  project: string;
}

/**
 * A pass becomes the canonical result and the one before it moves to attempts/; a failure is kept there and never replaces a
 * pass. `extra` goes into the result file only. Sets `completed` to false when the integrity record refuses the files.
 */
export function writeLiveEvidence(p: {
  result: LiveRunResult;
  extra: Record<string, unknown>;
  calls: CallLine[];
  resultFile: string;
  callsFile: string;
  secrets: Record<string, string>;
  root: string;
  say: (line: string) => void;
}): void {
  const { result, resultFile, callsFile, say } = p;
  const { commandStartedAt, project } = result;
  // The account's workers.dev subdomain never reaches the evidence: both files are redacted before any hash is taken.
  const callsText = `${JSON.stringify(redactWorkersDevSubdomains({ commandStartedAt, project, calls: p.calls }), null, 2)}\n`;
  // The calls file is covered by the integrity record through its hash in the result file (only *-result.json are recorded).
  const resultText = `${JSON.stringify({ ...redactWorkersDevSubdomains(result), ...p.extra, callsFile, callsSha256: createHash("sha256").update(callsText).digest("hex") }, null, 2)}\n`;
  for (const [name, text] of [
    [resultFile, resultText],
    [callsFile, callsText],
  ] as const) {
    const hits = findSecrets(text, p.secrets);
    if (hits.length > 0) throw new LiveProofRefusal(`refusing to write ${name}: it contains ${hits.join(" and ")}`);
  }
  const dir = join(p.root, "evidence", "deployed");
  const attempts = join(dir, "attempts");
  mkdirSync(attempts, { recursive: true });
  const stampOf = (iso: string) => iso.replace(/[:.]/g, "-");
  if (result.completed) {
    // A pass becomes the canonical result; the previous canonical pair moves to attempts/ under its own run's time.
    const previous = join(dir, resultFile);
    if (existsSync(previous)) {
      let previousStart = commandStartedAt;
      try {
        previousStart = String((JSON.parse(readFileSync(previous, "utf8")) as { commandStartedAt?: string }).commandStartedAt ?? commandStartedAt);
      } catch {
        // unreadable: filed under this run's time
      }
      for (const name of [resultFile, callsFile])
        if (existsSync(join(dir, name))) renameSync(join(dir, name), join(attempts, `${stampOf(previousStart)}-${name}`));
    }
    writeFileSync(join(dir, resultFile), resultText);
    writeFileSync(join(dir, callsFile), callsText);
  } else {
    // A failure never replaces a passing canonical result: it is kept as an attempt only.
    writeFileSync(join(attempts, `${stampOf(commandStartedAt)}-${resultFile}`), resultText);
    writeFileSync(join(attempts, `${stampOf(commandStartedAt)}-${callsFile}`), callsText);
  }
  const integrity = recordLiveIntegrity(p.root);
  if (!integrity.ok) {
    result.completed = false;
    say(`evidence:record-live refused: ${integrity.errors.join("; ")}`);
  } else
    say(
      `8. evidence written to evidence/deployed/${result.completed ? resultFile : `attempts/${stampOf(commandStartedAt)}-${resultFile}`} and recorded in integrity.json`,
    );
}
