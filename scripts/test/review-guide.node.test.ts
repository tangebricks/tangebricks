// Story 15.4: REVIEW.md names real things only. Every path in it exists, every `pnpm <script>` is a root script, and
// every code name (a function, a constant, a check id) appears in a file that the same rule names, so a rename
// in the code fails here instead of leaving reviewers with a rule about something that is gone. A name that is still in
// the file, in a comment for example, passes: this checks that the rule can be found, not that it is true.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const scripts = (JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

/** A path from the repository root: it has a slash or a file extension, and no glob. */
const PATH = /^\.?[\w-][\w.-]*(?:\/[\w.-]+)*\/?$/;
const isPath = (span: string) => PATH.test(span) && (span.includes("/") || /\.(?:ts|md|json|toml)$/.test(span));
/** A name made for the code: camelCase, PascalCase or CONSTANT_CASE. Plain words (`read`, `fetch`) are not checked, except LOWERCASE_NAMES. */
const LOWERCASE_NAMES = new Set(["scoped", "global"]);
const isCodeName = (span: string) =>
  LOWERCASE_NAMES.has(span) || (/^[A-Za-z]\w*$/.test(span) && (/[a-z][A-Z]/.test(span) || /^[A-Z]+(?:_[A-Z]+)+$/.test(span)));
/** File names said on their own ("a `CHANGELOG.md` section"), true of every brick rather than of one path. */
const PER_BRICK = new Set(["brick.manifest.json", "package.json", "CHANGELOG.md", "migrations/"]);

/** What is wrong with the names in a guide's text; empty when all are real. */
function nameProblems(markdown: string): string[] {
  const problems: string[] = [];
  let heading = "";
  for (const section of markdown.replace(/\r\n/g, "\n").split(/^(?=## |- )/m)) {
    const first = section.split("\n", 1)[0]!;
    if (first.startsWith("## ")) heading = first;
    const title = heading;
    const spans = [...section.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.replace(/\s+/g, " "));
    const files: string[] = [];
    for (const span of spans.filter(isPath)) {
      if (PER_BRICK.has(span)) continue;
      const full = join(repoRoot, span);
      if (!existsSync(full)) problems.push(`${title}: ${span} does not exist`);
      else if (statSync(full).isFile()) files.push(readFileSync(full, "utf8"));
    }
    for (const span of spans) {
      const script = /^pnpm (\S+)/.exec(span)?.[1];
      if (script && !(script in scripts)) problems.push(`${title}: pnpm ${script} is not a script of package.json`);
      if (isCodeName(span) && !files.some((text) => new RegExp(`\\b${span}\\b`).test(text))) problems.push(`${title}: ${span} is in no file its rule names`);
    }
  }
  return problems;
}

describe("REVIEW.md (story 15.4)", () => {
  const guide = readFileSync(join(repoRoot, "REVIEW.md"), "utf8");

  test("every path, script and code name in it is real", () => {
    expect(nameProblems(guide)).toEqual([]);
  });

  test("it stays short enough to read every time", () => {
    expect(guide.split("\n").length).toBeLessThan(200);
  });

  test("CONTRIBUTING.md and README.md link to it", () => {
    for (const file of ["CONTRIBUTING.md", "README.md"]) expect(readFileSync(join(repoRoot, file), "utf8"), file).toContain("](REVIEW.md)");
  });

  test("a missing path, script or code name is reported", () => {
    expect(nameProblems("## A\n\n`noSuchHelper` in `packages/sdk/src/scoped.ts`, `packages/sdk/src/gone.ts`, `pnpm lint:gone`.\n")).toEqual([
      "## A: packages/sdk/src/gone.ts does not exist",
      "## A: noSuchHelper is in no file its rule names",
      "## A: pnpm lint:gone is not a script of package.json",
    ]);
  });
});
