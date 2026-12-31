// Story 15.7: the proof files live in proof/. Moving them kept them the same proof, a change to any of them still makes the
// evidence stale, and one that is no longer watched, or is missing, is an error instead of silence.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evidenceStaleness } from "../lib/evidence-staleness.ts";
import { computeInputsHash } from "../proof-inputs.ts";

const repo = resolve(import.meta.dirname, "../..");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Read from the folder, not from the list the hash uses, so a file added to proof/ and left out of the hash fails here. */
const proofFiles = readdirSync(join(repo, "proof"), { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name)
  .sort();

/** A repository of proof files only, whose evidence was just measured. */
function measured(): string {
  const root = mkdtempSync(join(tmpdir(), "px-proof-inputs-"));
  roots.push(root);
  mkdirSync(join(root, "proof"));
  for (const file of proofFiles) cpSync(join(repo, "proof", file), join(root, "proof", file));
  mkdirSync(join(root, "evidence"));
  writeFileSync(join(root, "evidence", "verdicts.json"), JSON.stringify({ inputsHash: computeInputsHash(root).inputsHash }));
  return root;
}
const stale = async (root: string) => (await evidenceStaleness(root, async () => [])).stale;

describe("proof files", () => {
  it("are the register and the three test lists", () => {
    expect(proofFiles).toEqual(["h6-denial-tests.json", "h8-entity-tests.json", "hypotheses.json", "ported-tests.json"]);
  });

  it.each(proofFiles)("make the evidence stale when %s changes", async (file) => {
    const root = measured();
    expect(await stale(root)).toBe(false);
    const path = join(root, "proof", file);
    writeFileSync(path, readFileSync(path, "utf8") + "\n");
    expect(await stale(root)).toBe(true);
  });

  it.each(proofFiles)("are never skipped: %s missing is an error", (file) => {
    const root = measured();
    rmSync(join(root, "proof", file));
    expect(() => computeInputsHash(root)).toThrow(`proof/${file}`);
  });

  it("hash to what the same content hashed to at the repository root", () => {
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    const lines = proofFiles.map((file) => `${file}:${sha(readFileSync(join(repo, "proof", file), "utf8").replace(/\r\n/g, "\n"))}\n`);
    expect(computeInputsHash(measured()).inputsHash).toBe(sha(lines.join("")));
  });

  it("are not at the repository root any more", () => {
    for (const name of [...proofFiles, "corpus"]) expect(existsSync(join(repo, name)), name).toBe(false);
  });
});

describe("CI's importer filter", () => {
  it("runs the fidelity job for a change to the API spec corpus, and caches the folder the specs are fetched into", () => {
    const ci = readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8");
    const filter = new RegExp(/grep -E '([^']*integrations[^']*)'/.exec(ci)![1]!);
    for (const path of [
      "proof/corpus/real-specs/manifest.json",
      "proof/corpus/extra/cashfree-pg-min.openapi.json",
      "integrations/slack/curation.config.json",
    ]) {
      expect(filter.test(path), path).toBe(true);
    }
    expect(filter.test("proof/hypotheses.json")).toBe(false);
    const cached = [ci, readFileSync(join(repo, ".github/workflows/evidence-refresh.yml"), "utf8")];
    for (const workflow of cached) {
      const manifest = /hashFiles\('([^']*manifest\.json)'\)/.exec(workflow)![1]!;
      expect(existsSync(join(repo, manifest)), manifest).toBe(true);
      expect(workflow).toContain(`path: ${manifest.replace(/manifest\.json$/, ".cache")}\n`);
    }
    // The path fetch-real-specs.ts writes to is ignored by git, or evidence:refresh would refuse the tree as dirty.
    expect(readFileSync(join(repo, ".gitignore"), "utf8").split(/\r?\n/)).toContain("proof/corpus/real-specs/.cache/");
    expect(readFileSync(join(repo, "scripts/fetch-real-specs.ts"), "utf8")).toContain('"proof/corpus/real-specs/.cache"');
  });
});
