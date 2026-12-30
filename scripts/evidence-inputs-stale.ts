// Prints `waiting` when the committed evidence was measured on other proof inputs than this tree's (evidence/verdicts.json's
// inputsHash), else nothing. CI's first job runs it on a pull request's own commit, before anything is installed, so it
// uses Node alone. It is one of the reasons `pnpm evidence:stale` answers stale, so whenever this prints `waiting` the
// evidence-refresh workflow refreshes, and the bot's commit starts the full run (docs/evidence-provenance.md).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeInputsHash } from "./proof-inputs.ts";

export function evidenceInputsStale(root: string): boolean {
  const { inputsHash } = JSON.parse(readFileSync(join(root, "evidence", "verdicts.json"), "utf8")) as { inputsHash?: string };
  return inputsHash !== computeInputsHash(root).inputsHash;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (evidenceInputsStale(resolve(import.meta.dirname, ".."))) console.log("waiting");
}
