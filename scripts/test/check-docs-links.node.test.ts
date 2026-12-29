// Story 4.7: `pnpm docs:links` (scripts/check-docs-links.ts). Relative links and #anchors in README.md, CONTRIBUTING.md,
// REVIEW.md, SECURITY.md and docs/**/*.md must resolve; links in code are ignored and http(s)/mailto links are never fetched.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { anchorsOf, checkDocsLinks, docsFiles, headingSlug, linksOf, startTxtLinkProblems, urlsOf } from "../check-docs-links.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A throwaway repository with the given files. */
function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "px-docs-links-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("story 4.7: heading slugs and anchors", () => {
  test("slugs as GitHub does: lowercase, punctuation dropped, spaces to dashes", () => {
    expect(headingSlug("Run it locally")).toBe("run-it-locally");
    expect(headingSlug("The final summary (line 8)")).toBe("the-final-summary-line-8");
    expect(headingSlug("Refreshed by CI on pull requests")).toBe("refreshed-by-ci-on-pull-requests");
    expect(headingSlug("`npm run dev` fails: Node 22.12?")).toBe("npm-run-dev-fails-node-2212");
    expect(headingSlug("Free vs Paid -- what bites")).toBe("free-vs-paid----what-bites");
  });

  test("repeated headings get -1, -2; headings in code fences are not headings; links in a heading count as text", () => {
    const anchors = anchorsOf(
      ["# Title", "## Setup", "## Setup", "```sh", "# not a heading", "```", "## See [eject](eject.md)", '<a name="custom"></a>'].join("\n"),
    );
    expect([...anchors].sort()).toEqual(["custom", "see-eject", "setup", "setup-1", "title"]);
  });

  test("links in fenced code and inline code are ignored; reference definitions are links", () => {
    const links = linksOf(["[a](a.md)", "`[b](b.md)`", "```md", "[c](c.md)", "```", "[d]: d.md", '[e](e.md#x "title")'].join("\n"));
    expect(links).toEqual([
      { line: 1, target: "a.md" },
      { line: 6, target: "d.md" },
      { line: 7, target: "e.md#x" },
    ]);
  });
});

describe("linksOf: targets in angle brackets", () => {
  test("keeps spaces inside <...> and leaves the other link forms as they were", () => {
    const links = linksOf(
      [
        "See [a](<missing file.md>) and [b](<nospace.md>) and [c](plain.md)",
        '[d](<with space.md#top> "title") [e](plain.md "title") [f](<> )',
        "[ref]: <ref target.md> 'x'",
        "[g](<docs/a b.md>) [h](docs/c.md)",
      ].join("\n"),
    );
    expect(links).toEqual([
      { line: 1, target: "missing file.md" },
      { line: 1, target: "nospace.md" },
      { line: 1, target: "plain.md" },
      { line: 2, target: "with space.md#top" },
      { line: 2, target: "plain.md" },
      { line: 2, target: "" },
      { line: 3, target: "ref target.md" },
      { line: 4, target: "docs/a b.md" },
      { line: 4, target: "docs/c.md" },
    ]);
  });

  test("a reference definition reads a <target with spaces> whole, like an inline link", () => {
    const links = linksOf(
      ["[a]: <docs/my guide.md>", '[b]: <docs/my guide.md> "Title"', "[c]: docs/c.md", "[^1]: a footnote, not a link", "[d]: <docs/plain.md>"].join("\n"),
    );
    expect(links).toEqual([
      { line: 1, target: "docs/my guide.md" },
      { line: 2, target: "docs/my guide.md" },
      { line: 3, target: "docs/c.md" },
      { line: 5, target: "docs/plain.md" },
    ]);
  });

  test("a reference definition to a missing file with spaces is reported, and an existing one passes", () => {
    const root = repo({
      "README.md": ["# Readme", "", "[gone]: <docs/missing file.md>", "[here]: <docs/my guide.md>", "", "See [here] and [gone]."].join("\n"),
      "docs/my guide.md": "# Intro\n",
    });
    expect(checkDocsLinks(root, ["README.md"])).toEqual({
      problems: [{ file: "README.md", line: 3, link: "docs/missing file.md", why: "docs/missing file.md does not exist" }],
      checked: 1,
    });
  });

  test("a link to a missing file with spaces is reported, and an existing one passes", () => {
    const root = repo({
      "README.md": "[a](<docs/missing file.md>) [b](<docs/my guide.md>) [c](<docs/my guide.md#intro>)\n",
      "docs/my guide.md": "# Intro\n",
    });
    expect(checkDocsLinks(root, ["README.md"])).toEqual({
      problems: [{ file: "README.md", line: 1, link: "docs/missing file.md", why: "docs/missing file.md does not exist" }],
      checked: 2,
    });
  });
});

describe("story 4.7: checkDocsLinks", () => {
  test("good docs: every link resolves, and http(s)/mailto are skipped, not fetched", () => {
    const root = repo({
      "README.md": "[start](docs/quick-start.md#run-it) [guides](docs/) [self](#top) [web](https://example.invalid/x) [mail](mailto:a@b.c)\n\n# Top\n",
      "docs/quick-start.md": "# Quick start\n\n## Run it\n\n[back](../README.md)\n",
    });
    expect(checkDocsLinks(root, ["README.md", "docs/quick-start.md"])).toEqual({ problems: [], checked: 4 });
  });

  test("broken links fail, naming file:line, the link and why", () => {
    const root = repo({
      "README.md": [
        "# Readme",
        "",
        "[gone](docs/missing.md)",
        "[bad anchor](docs/a.md#nope)",
        "[self](#also-nope)",
        "[root](/docs/a.md)",
        "[out](../elsewhere.md)",
        "[ftp](ftp://x)",
      ].join("\n"),
      "docs/a.md": "# A\n",
    });
    const { problems } = checkDocsLinks(root, ["README.md"]);
    expect(problems).toEqual([
      { file: "README.md", line: 3, link: "docs/missing.md", why: "docs/missing.md does not exist" },
      { file: "README.md", line: 4, link: "docs/a.md#nope", why: "docs/a.md has no heading #nope" },
      { file: "README.md", line: 5, link: "#also-nope", why: "README.md has no heading #also-nope" },
      { file: "README.md", line: 6, link: "/docs/a.md", why: "a link from the site root; use a path relative to this file" },
      { file: "README.md", line: 7, link: "../elsewhere.md", why: "it points outside the repository" },
      { file: "README.md", line: 8, link: "ftp://x", why: "not a relative link, and not http(s) or mailto" },
    ]);
  });

  test("the files checked: README.md, CONTRIBUTING.md, REVIEW.md, SECURITY.md and every .md under docs/", () => {
    const root = repo({
      "README.md": "",
      "CONTRIBUTING.md": "",
      "REVIEW.md": "",
      "SECURITY.md": "",
      "docs/a.md": "",
      "docs/sub/b.md": "",
      "docs/c.txt": "",
      "other.md": "",
    });
    expect(docsFiles(root)).toEqual(["README.md", "CONTRIBUTING.md", "REVIEW.md", "SECURITY.md", "docs/a.md", "docs/sub/b.md"]);
  });

  test("the READMEs of bricks/*/ and packages/*/ are checked too, never anything under node_modules or dist", () => {
    const root = repo({
      "README.md": "",
      "docs/a.md": "",
      "bricks/zeta/README.md": "",
      "bricks/alpha/README.md": "",
      "bricks/alpha/docs/inner.md": "",
      "bricks/no-readme/package.json": "",
      "packages/mcp/README.md": "",
      "packages/mcp/node_modules/dep/README.md": "",
      "packages/mcp/dist/README.md": "",
      "packages/node_modules/README.md": "",
      "packages/dist/README.md": "",
    });
    expect(docsFiles(root)).toEqual(["README.md", "docs/a.md", "bricks/alpha/README.md", "bricks/zeta/README.md", "packages/mcp/README.md"]);
  });

  test("a broken relative link in a package README is reported", () => {
    const root = repo({ "README.md": "", "packages/p/README.md": "[gone](../../docs/nothing.md)\n" });
    expect(checkDocsLinks(root, docsFiles(root)).problems).toEqual([
      { file: "packages/p/README.md", line: 1, link: "../../docs/nothing.md", why: "docs/nothing.md does not exist" },
    ]);
  });

  test("the repository's own docs have no broken link, and the CLI exits 1 on a broken one", () => {
    const { problems } = checkDocsLinks(repoRoot, docsFiles(repoRoot));
    expect(problems).toEqual([]);
    const broken = repo({ "README.md": "[x](docs/nothing.md)\n", "scripts/.keep": "" });
    const cli = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-docs-links.ts"), "--root", broken], { encoding: "utf8" });
    expect(cli.status).toBe(1);
    expect(`${cli.stdout}${cli.stderr}`).toContain("README.md:1");
    expect(checkDocsLinks(broken, ["README.md"]).problems.map((p) => `${p.file}:${p.line}`)).toEqual(["README.md:1"]);
    // a malformed %-escape is a listed problem, not a crash; a footnote is not a link
    const odd = repo({ "README.md": "[x](a%zz.md)\n\n[^1]: Some text\n", "scripts/.keep": "" });
    expect(checkDocsLinks(odd, ["README.md"]).problems.map((p) => `${p.file}:${p.line}`)).toEqual(["README.md:1"]);
  });
});

describe("story 4.24: docs/start.txt's absolute links", () => {
  const GH = "https://github.com/tangebricks/tangebricks/blob/main";

  test("urlsOf finds each URL with its line, sentence punctuation and closing brackets left out", () => {
    expect(urlsOf(`See ${GH}/docs/a.md.\n(https://nodejs.org/) and http://localhost:8787/mcp, then "x"`)).toEqual([
      { line: 1, url: `${GH}/docs/a.md` },
      { line: 2, url: "https://nodejs.org/" },
      { line: 2, url: "http://localhost:8787/mcp" },
    ]);
  });

  test("repository links must reach a file (and heading); other URLs must be known public addresses", () => {
    const root = repo({
      "docs/a.md": "# Title\n\n## Where is it?\n",
      "docs/bricks/README.md": "",
      "docs/start.txt": [
        `${GH}/docs/a.md#where-is-it`,
        `${GH}/docs/bricks/README.md`,
        "https://github.com/tangebricks/tangebricks/tree/main/docs/bricks/",
        "https://tangebricks.com/start.txt and http://localhost:8787",
        `${GH}/docs/gone.md`,
        `${GH}/docs/a.md#no-such-heading`,
        "https://example.com/somewhere",
        "https://github.com/tangebricks/tangebricks/blob/some-branch/docs/a.md",
      ].join("\n"),
    });
    const { problems, checked } = startTxtLinkProblems(root);
    expect(checked).toBe(5);
    expect(problems.map((p) => `${p.line}: ${p.why}`)).toEqual([
      "5: docs/gone.md does not exist",
      "6: docs/a.md has no heading #no-such-heading",
      "7: neither a file of this repository on GitHub (blob/main or tree/main) nor a known public address (START_TXT_PUBLIC)",
      "8: neither a file of this repository on GitHub (blob/main or tree/main) nor a known public address (START_TXT_PUBLIC)",
    ]);
  });

  test("the repository's own docs/start.txt has no broken link, and the CLI fails on a broken one", () => {
    const { problems, checked } = startTxtLinkProblems(repoRoot);
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(5);
    const broken = repo({ "README.md": "", "docs/start.txt": `${GH}/docs/nothing.md\n` });
    const cli = spawnSync(process.execPath, [join(repoRoot, "scripts", "check-docs-links.ts"), "--root", broken], { encoding: "utf8" });
    expect(cli.status).toBe(1);
    expect(`${cli.stdout}${cli.stderr}`).toContain("docs/start.txt:1");
  });
});
