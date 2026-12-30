import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evidenceInputsStale } from "../evidence-inputs-stale.ts";
import { WHAT_WORKS_END, WHAT_WORKS_START } from "../generate-readme.ts";
import { isGenerated, mergeMain } from "../merge-main.ts";
import { computeInputsHash } from "../proof-inputs.ts";

// Story 15.6, part B: `pnpm merge:main` settles generated files only, and CI waits for the evidence bot only when the
// evidence is stale.

const made: string[] = [];
afterEach(() => {
  while (made.length) rmSync(made.pop()!, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "merge-main-test-"));
  made.push(dir);
  return dir;
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function commit(cwd: string, files: Record<string, string>, message: string): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}
const readme = (intro: string, generated: string, outro = "end") => `${intro}\n\n\n\n${WHAT_WORKS_START}\n${generated}\n${WHAT_WORKS_END}\n\n\n\n${outro}\n`;

/** A clone on a branch, whose `mine` and main's `theirs` both follow `base`. */
function diverged(base: Record<string, string>, mine: Record<string, string>, theirs: Record<string, string>): string {
  const origin = folder();
  git(origin, "init", "-q", "-b", "main");
  commit(origin, base, "base");
  const clone = folder();
  git(clone, "clone", "-q", origin, ".");
  git(clone, "config", "user.name", "Test");
  git(clone, "config", "user.email", "test@example.com");
  git(clone, "config", "core.autocrlf", "false");
  git(clone, "switch", "-q", "-c", "mine");
  commit(clone, mine, "mine");
  commit(origin, theirs, "theirs");
  return clone;
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");

describe("pnpm merge:main", () => {
  it("takes main's generated files and keeps what both sides wrote", () => {
    const root = diverged(
      { "evidence/verdicts.json": "0\n", "README.md": readme("intro", "0"), "a.ts": "0\n" },
      { "evidence/verdicts.json": "mine\n", "README.md": readme("my intro", "mine"), "a.ts": "mine\n" },
      { "evidence/verdicts.json": "main\n", "README.md": readme("intro", "main", "main's end") },
    );
    expect(mergeMain(root, [])).toBe(0);
    expect(read(root, "evidence/verdicts.json")).toBe("main\n");
    expect(read(root, "README.md")).toBe(readme("my intro", "main", "main's end"));
    expect(read(root, "a.ts")).toBe("mine\n");
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(root, "log", "-1", "--format=%P").trim().split(" ")).toHaveLength(2);
    expect(git(root, "log", "-1", "--format=%B")).toContain("Signed-off-by: Test <test@example.com>");
  });

  it("commits nothing when a file a person wrote conflicts, and leaves its conflict in place", () => {
    const root = diverged(
      { "evidence/verdicts.json": "0\n", "a.ts": "0\n", "README.md": readme("intro", "0") },
      { "evidence/verdicts.json": "mine\n", "a.ts": "mine\n", "README.md": readme("my intro", "mine") },
      { "evidence/verdicts.json": "main\n", "a.ts": "main\n", "README.md": readme("main's intro", "main") },
    );
    expect(mergeMain(root, [])).toBe(1);
    expect(git(root, "log", "-1", "--format=%s").trim()).toBe("mine");
    expect(git(root, "diff", "--name-only", "--diff-filter=U").trim().split("\n")).toEqual(["README.md", "a.ts"]);
    expect(read(root, "a.ts")).toContain("<<<<<<<");
    expect(read(root, "README.md")).toContain("<<<<<<<");
  });

  it("leaves a generated file that one side deleted to a person", () => {
    const root = diverged({ "evidence/old.json": "0\n", "a.ts": "0\n" }, { "a.ts": "mine\n" }, { "evidence/old.json": "main\n" });
    git(root, "rm", "-q", "evidence/old.json");
    git(root, "commit", "-q", "-m", "retire it");
    expect(mergeMain(root, [])).toBe(1);
    expect(git(root, "diff", "--name-only", "--diff-filter=U").trim()).toBe("evidence/old.json");
    expect(git(root, "log", "-1", "--format=%s").trim()).toBe("retire it");
  });

  it("commits nothing when a generator fails on the merged code", () => {
    const root = diverged({ "a.ts": "0\n" }, { "gen.mjs": "process.exit(3);\n" }, { "c.ts": "1\n" });
    expect(mergeMain(root, ["gen.mjs"])).toBe(1);
    expect(git(root, "log", "-1", "--format=%s").trim()).toBe("mine");
  });

  it("refuses uncommitted changes", () => {
    const root = diverged({ "a.ts": "0\n" }, { "b.ts": "1\n" }, { "c.ts": "1\n" });
    writeFileSync(join(root, "a.ts"), "edited\n");
    expect(mergeMain(root, [])).toBe(1);
    expect(git(root, "log", "-1", "--format=%s").trim()).toBe("mine");
  });

  it("treats live results, quarantined files, baselines and code as written by people", () => {
    for (const path of ["evidence/verdicts.json", "PROOF.md", "docs/bricks/core-auth.md", "apps/studio-web/src/catalog-data.json"]) {
      expect(isGenerated(path), path).toBe(true);
    }
    for (const path of ["evidence/deployed/h12.json", "evidence/quarantine/x.json", "evidence/importer-fidelity.baseline.json", "README.md", "docs/x.md"]) {
      expect(isGenerated(path), path).toBe(false);
    }
  });
});

describe("CI waits for the evidence bot", () => {
  it("only while the evidence was measured on other inputs", () => {
    const root = folder();
    const repo = resolve(import.meta.dirname, "../..");
    for (const file of ["hypotheses.json", "ported-tests.json"]) cpSync(join(repo, file), join(root, file));
    mkdirSync(join(root, "evidence"));
    const record = () => writeFileSync(join(root, "evidence", "verdicts.json"), JSON.stringify({ inputsHash: computeInputsHash(root).inputsHash }));
    record();
    expect(evidenceInputsStale(root)).toBe(false);
    writeFileSync(join(root, "hypotheses.json"), "{}");
    expect(evidenceInputsStale(root)).toBe(true);
    record();
    expect(evidenceInputsStale(root)).toBe(false);
  });

  it("and cp0 fails meanwhile: it asks every job it needs for success", () => {
    const ci = readFileSync(resolve(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8");
    const cp0 = ci.slice(ci.indexOf("\n  cp0:"), ci.indexOf("\n  changes:"));
    const needs = /needs: \[([^\]]*)\]/
      .exec(cp0)![1]!
      .split(",")
      .map((n) => n.trim());
    expect(needs.length).toBeGreaterThan(9);
    for (const job of needs) expect(cp0, job).toContain(`"\${{ needs.${job}.result }}"`);
    const waiting = cp0.indexOf('= "waiting" ]');
    expect(waiting).toBeGreaterThan(0);
    expect(cp0.slice(waiting, cp0.indexOf("\n", waiting))).toContain("exit 1");
  });
});
