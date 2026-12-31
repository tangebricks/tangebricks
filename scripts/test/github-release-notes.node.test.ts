// The last step of .github/workflows/release.yml, run as it is written with a stand-in for `gh`. It runs once every
// package is on npm, so nothing it trips over can be taken back: GitHub refuses a text of more than 125,000 characters.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, expect, test } from "vitest";

const workflow = readFileSync(resolve(import.meta.dirname, "..", "..", ".github", "workflows", "release.yml"), "utf8").replace(/\r\n/g, "\n");
const step = workflow.split("- name: Create the GitHub Release\n")[1]!.split("        run: |\n")[1]!;
const script = step
  .split("\n")
  .map((line) => line.replace(/^ {10}/, ""))
  .join("\n");

/** Git's bash on Windows, where plain `bash` can be WSL's. */
const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
const BASE = "https://github.com/tangebricks/tangebricks/blob/v0.7.0";
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs the step in a folder with these files; the notes and flags `gh release create` got. */
function release(files: Record<string, string>): { status: number | null; out: string; notes: string; args: string } {
  const dir = mkdtempSync(join(tmpdir(), "px-gh-release-"));
  made.push(dir);
  for (const [path, text] of Object.entries({
    ...files,
    "bin/gh": '#!/usr/bin/env bash\nif [ "$2" = view ]; then exit 1; fi\necho "$*" > created.txt\n',
    "step.sh": script,
  })) {
    mkdirSync(resolve(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  chmodSync(join(dir, "bin", "gh"), 0o755);
  const run = spawnSync(bash, ["-e", "step.sh"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, TAG: "v0.7.0", GITHUB_REPOSITORY: "tangebricks/tangebricks" },
  });
  const read = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "");
  return { status: run.status, out: `${run.stdout}${run.stderr}${run.error?.message ?? ""}`, notes: read("release-notes.md"), args: read("created.txt") };
}

const changelog = (body: string) => `# Changelog\n\n## [Unreleased]\n\n## [0.7.0] - 2027-01-02\n\n${body}\n\n## [0.6.0] - 2026-12-15\n\nold notes\n`;

test("the notes are the version's section of CHANGELOG.md, with links that work outside the repository", () => {
  const r = release({
    "CHANGELOG.md": changelog("- One, see [the guide](docs/a.md#part) and [the rest](CHANGELOG.md#070) and [site](https://example.com/docs/b)."),
  });
  expect(r.out).toBe("");
  expect(r.status).toBe(0);
  expect(r.args).toContain("release create v0.7.0 --repo tangebricks/tangebricks --verify-tag");
  expect(r.args).toContain("--latest");
  expect(r.notes).toContain("npm create @tangebricks@0.7.0");
  expect(r.notes).toContain(`[the guide](${BASE}/docs/a.md#part) and [the rest](${BASE}/CHANGELOG.md#070) and [site](https://example.com/docs/b)`);
  expect(r.notes).not.toContain("old notes");
  expect(r.notes).not.toContain("The rest is in");
});

test("a release with short notes of its own gets those", () => {
  const r = release({ "CHANGELOG.md": changelog("- long"), "releases/v0.7.0.notes.md": "Short.\n\nAll of it: [changelog](CHANGELOG.md).\n" });
  expect(r.status).toBe(0);
  expect(r.notes).toContain(`Short.\n\nAll of it: [changelog](${BASE}/CHANGELOG.md).`);
  expect(r.notes).not.toContain("- long");
});

test("short notes of one line are enough, and links written from their own folder work", () => {
  const r = release({ "CHANGELOG.md": changelog("- long"), "releases/v0.7.0.notes.md": "See [all](../CHANGELOG.md) and [how](../docs/a.md#b)." });
  expect(r.out).toBe("");
  expect(r.status).toBe(0);
  expect(r.notes).toContain(`See [all](${BASE}/CHANGELOG.md) and [how](${BASE}/docs/a.md#b).`);
});

test("a section longer than GitHub takes is cut at a line and says where the rest is", () => {
  const line = `- ${"é".repeat(98)}`;
  const r = release({ "CHANGELOG.md": changelog(Array(2_000).fill(line).join("\n")) });
  expect(r.status).toBe(0);
  expect(r.args).toContain("--notes-file release-notes.md");
  expect(r.notes.length).toBeLessThan(125_000);
  expect(r.notes.length).toBeGreaterThan(50_000);
  expect(r.notes.trimEnd().split("\n").slice(-3)).toEqual([line, "", `The rest is in the [changelog](${BASE}/CHANGELOG.md).`]);
});

test("a version without notes creates nothing", () => {
  const r = release({ "CHANGELOG.md": "# Changelog\n\n## [0.6.0] - 2026-12-15\n\nold notes\n" });
  expect(r.status).toBe(1);
  expect(r.args).toBe("");
});
