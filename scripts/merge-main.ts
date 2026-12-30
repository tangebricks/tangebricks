#!/usr/bin/env node
/**
 * `pnpm merge:main`: merges origin/main into the current branch and settles the conflicts in generated files, which every
 * merge into main causes in every other open pull request. They take main's copy and are generated again from it.
 *
 * It settles nothing a person wrote: when any other file conflicts, the merge stays open with the generated files done
 * and the rest listed, to finish by hand. It measures nothing either. When the merge changes what the evidence
 * measures, main's evidence is stale for the merged code, and the evidence-refresh workflow (or `pnpm evidence:refresh`
 * on a fork) measures it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WHAT_WORKS_END, WHAT_WORKS_START } from "./generate-readme.ts";
import { FINALIZE_STEPS, isRefreshable } from "./lib/refresh-evidence-core.ts";

/** Written by scripts only: what the evidence-refresh workflow commits, README.md apart (one section of it is generated). */
const GENERATED = [
  /^PROOF\.md$/,
  /^docs\/bricks\//,
  /^docs\/llms\.txt$/,
  /^catalog\.json$/,
  /^apps\/studio-web\/src\/catalog-data\.json$/,
  /^packages\/assembler\/catalog\.generated\.ts$/,
];

/** Only a script writes this file, so a merge may take main's copy. In evidence/, exactly what evidence:refresh writes. */
export function isGenerated(path: string): boolean {
  return path.startsWith("evidence/") ? isRefreshable(path.slice("evidence/".length)) : GENERATED.some((g) => g.test(path));
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
}

/** `text` with the README's generated section replaced by `section` (both with their markers); unchanged without markers. */
function withSection(text: string, section: string): string {
  const start = text.indexOf(WHAT_WORKS_START);
  const end = text.indexOf(WHAT_WORKS_END);
  return start < 0 || end < start ? text : text.slice(0, start) + section + text.slice(end + WHAT_WORKS_END.length);
}

/** Merges README.md with main's generated section on every side; false when what people wrote conflicts too. */
function mergeReadme(root: string): boolean {
  const [base, ours, theirs] = [1, 2, 3].map((stage) => git(root, "show", `:${stage}:README.md`)) as [string, string, string];
  const start = theirs.indexOf(WHAT_WORKS_START);
  const end = theirs.indexOf(WHAT_WORKS_END);
  if (start < 0 || end < start) return false;
  const section = theirs.slice(start, end + WHAT_WORKS_END.length);
  const dir = mkdtempSync(join(tmpdir(), "merge-main-"));
  try {
    const files = [ours, base, theirs].map((text, i) => {
      const path = join(dir, String(i));
      writeFileSync(path, withSection(text, section));
      return path;
    });
    // Exit 0: merged. Above 0: the number of conflicts, left to a person in git's own version of the file.
    const merged = spawnSync("git", ["merge-file", "-p", ...files], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    if (merged.status !== 0) return false;
    writeFileSync(join(root, "README.md"), merged.stdout);
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Settles the open merge's conflicts in generated files and stages them; returns the files left to a person. */
export function settleGenerated(root: string): string[] {
  const left: string[] = [];
  for (const path of git(root, "diff", "--name-only", "--diff-filter=U", "-z").split("\0").filter(Boolean)) {
    // Stage 2 is the branch's copy, stage 3 main's. Without either, one side deleted the file: a person decides.
    const stages = git(root, "ls-files", "-u", "--", path);
    const inBoth = stages.includes(" 2\t") && stages.includes(" 3\t");
    if (path === "README.md" && inBoth && mergeReadme(root)) git(root, "add", "--", path);
    else if (isGenerated(path) && inBoth) {
      git(root, "checkout", "--theirs", "--", path);
      git(root, "add", "--", path);
    } else left.push(path);
  }
  return left;
}

/** The generators evidence:refresh ends with; its checks are left to CI. */
const GENERATORS = FINALIZE_STEPS.filter((step) => !step.includes("check"));

export function mergeMain(root: string, generators: readonly string[] = GENERATORS): number {
  if (git(root, "status", "--porcelain").trim() !== "") {
    console.error("merge:main: commit or stash your changes first");
    return 1;
  }
  git(root, "fetch", "--quiet", "origin", "main");
  const merge = spawnSync("git", ["merge", "--no-ff", "--no-commit", "origin/main"], { cwd: root, encoding: "utf8" });
  const merging = spawnSync("git", ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"], { cwd: root }).status === 0;
  if (!merging) {
    console.log(`${merge.stdout}${merge.stderr}`.trim());
    return merge.status ?? 1;
  }
  const left = settleGenerated(root);
  if (left.length > 0) {
    console.error(`merge:main: these files conflict and are yours to settle. Then run \`pnpm catalog:build\`, \`git add\` and \`git commit -s\`:`);
    for (const path of left) console.error(`  ${path}`);
    return 1;
  }
  for (const step of generators) {
    if (spawnSync(process.execPath, [step], { cwd: root, stdio: "inherit" }).status === 0) continue;
    console.error(
      `merge:main: ${step} failed on the merged code. The merge is still open: fix it, run ${generators.slice(generators.indexOf(step)).join(", ")}, then \`git add\` and \`git commit -s\`, or \`git merge --abort\``,
    );
    return 1;
  }
  git(root, "add", "--update");
  git(root, "commit", "--quiet", "--signoff", "-m", "Merge main");
  console.log("merge:main: merged. CI measures the evidence again if the merged code needs it.");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = mergeMain(resolve(import.meta.dirname, ".."));
