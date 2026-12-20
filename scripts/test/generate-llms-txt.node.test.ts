// Story 4.25: docs/llms.txt is written by scripts/generate-llms-txt.ts, and its --check fails on any drift.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { startTxtLinkProblems } from "../check-docs-links.ts";
import { LLMS_TXT, llmsTxt, llmsTxtProblems } from "../generate-llms-txt.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(repoRoot, "scripts", "generate-llms-txt.ts");
const roots: string[] = [];
afterAll(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));

const brickPage = (title: string, tier: string, summary: string) =>
  `<!-- Generated -->\n\n# ${title}\n\n\`@tangebricks/x\` · version 1.0.0 · ${tier} tier · misc\n\n> ${summary}\n\nMore.\n`;

/** A root with every hand-listed doc (as the repository's llms.txt links them), a brick index and two brick pages. */
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "px-llms-"));
  roots.push(root);
  mkdirSync(join(root, "docs", "bricks"), { recursive: true });
  for (const m of llmsTxt(repoRoot).matchAll(/\/blob\/main\/(docs\/[^)\s]+)\)/g))
    if (!m[1]!.startsWith("docs/bricks/")) writeFileSync(join(root, m[1]!), "# Doc\n");
  writeFileSync(join(root, "docs", "bricks", "README.md"), "# Brick reference\n");
  writeFileSync(join(root, "docs", "bricks", "alpha.md"), brickPage("Alpha Brick", "production", "Does alpha things."));
  writeFileSync(join(root, "docs", "bricks", "beta.md"), brickPage("Beta Brick", "beta", "Does beta things"));
  writeFileSync(join(root, LLMS_TXT), llmsTxt(root));
  return root;
}

const check = (root: string) => spawnSync(process.execPath, [script, "--check", "--root", root], { encoding: "utf8" });

describe("story 4.25: docs/llms.txt", () => {
  test("the committed file is what the script writes, and every link in it reaches a file of this repository", () => {
    expect(llmsTxtProblems(repoRoot)).toEqual([]);
    expect(startTxtLinkProblems(repoRoot, LLMS_TXT).problems).toEqual([]);
    const text = readFileSync(join(repoRoot, LLMS_TXT), "utf8");
    // The llmstxt.org shape: a title, a one-line summary, then sections of "- [title](url): what" lines.
    expect(text).toMatch(/^# Tangebricks\n\n> .+\n/);
    for (const line of text.split("\n").filter((l) => l.startsWith("- ")))
      expect(line).toMatch(/^- \[[^\]]+\]\(https:\/\/github\.com\/tangebricks\/tangebricks\/blob\/main\/[^)]+\): \S/);
    for (const page of readdirSync(join(repoRoot, "docs", "bricks")).filter((f) => f.endsWith(".md"))) expect(text, page).toContain(`/docs/bricks/${page})`);
    expect(text).toContain("/docs/start.txt)");
  });

  test("each brick page becomes one line: its title, its summary and its tier", () => {
    const text = llmsTxt(fixture());
    expect(text).toContain("- [Alpha Brick](https://github.com/tangebricks/tangebricks/blob/main/docs/bricks/alpha.md): Does alpha things (production tier).");
    expect(text).toContain("- [Beta Brick](https://github.com/tangebricks/tangebricks/blob/main/docs/bricks/beta.md): Does beta things (beta tier).");
  });

  test("--check passes on the written file, and fails on a planted change and on a brick page not yet listed", () => {
    const root = fixture();
    expect(check(root).status).toBe(0);

    writeFileSync(join(root, LLMS_TXT), readFileSync(join(root, LLMS_TXT), "utf8").replace("Does alpha things", "Does other things"));
    const planted = check(root);
    expect(planted.status).toBe(1);
    expect(planted.stderr).toContain("differs from what scripts/generate-llms-txt.ts writes (run pnpm docs:llms)");
    expect(planted.stderr).toContain("Does other things");

    writeFileSync(join(root, LLMS_TXT), llmsTxt(root));
    writeFileSync(join(root, "docs", "bricks", "gamma.md"), brickPage("Gamma Brick", "beta", "Does gamma things."));
    const unlisted = check(root);
    expect(unlisted.status).toBe(1);
    expect(unlisted.stderr).toContain("Gamma Brick");
  });

  test("a missing llms.txt, a listed doc that is gone, or a page that is not a generated brick page is reported", () => {
    const root = fixture();
    rmSync(join(root, LLMS_TXT));
    expect(llmsTxtProblems(root)).toEqual([`${LLMS_TXT} does not exist (run pnpm docs:llms)`]);
    rmSync(join(root, "docs", "troubleshooting.md"));
    expect(() => llmsTxt(root)).toThrow("docs/troubleshooting.md is listed in scripts/generate-llms-txt.ts but does not exist");
    writeFileSync(join(root, "docs", "troubleshooting.md"), "# Doc\n");
    writeFileSync(join(root, "docs", "bricks", "hand.md"), "# Written by hand\n");
    expect(() => llmsTxt(root)).toThrow("docs/bricks/hand.md: no title, summary line");
  });
});
