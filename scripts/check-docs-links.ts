#!/usr/bin/env node
/**
 * scripts/check-docs-links.ts (`pnpm docs:links`, story 4.7; part of `pnpm ci:gates`)
 *
 * Every relative link in README.md, CONTRIBUTING.md, REVIEW.md, SECURITY.md, docs/**\/*.md and the README of each brick and package (the
 * ones npm shows for each published package) must reach a file or folder that exists, and every
 * `#anchor` (on its own, or after a Markdown file) must name a heading of that file, slugged as GitHub slugs it. Links
 * inside code (fenced blocks and `inline code`) are ignored, and http(s) and mailto links are skipped: nothing is
 * fetched. Exit 1 lists each problem as file:line, the link and why; exit 0 prints how many links were checked.
 *
 * Story 4.24: docs/start.txt is plain text served from tangebricks.com, so its links are absolute. Each link into this
 * repository on GitHub (`https://github.com/tangebricks/tangebricks/blob|tree/main/<path>[#anchor]`) must reach a file
 * or folder here (and the anchor a heading), and every other URL must be on START_TXT_PUBLIC, a short list of known
 * public addresses; nothing is fetched. Story 4.25: docs/llms.txt (LLMS_TXT) is served from there too, and its links are
 * checked the same way.
 *
 * Usage: node scripts/check-docs-links.ts [--root <dir>]   (default: this repository)
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));

export interface LinkProblem {
  /** The file the link is in, relative to the root, with forward slashes. */
  file: string;
  line: number;
  link: string;
  why: string;
}

/** GitHub's heading slug: lowercase, punctuation dropped (word characters, spaces, dashes kept), spaces to dashes. */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "")
    .replace(/ /g, "-");
}

/** Markdown with fenced code blocks blanked out (lines kept, so line numbers hold). */
function withoutFences(markdown: string): string[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let fence: string | null = null;
  return lines.map((line) => {
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (open) {
        fence = open[1]!;
        return "";
      }
      return line;
    }
    if (
      open &&
      open[1]!.startsWith(fence) &&
      line
        .trim()
        .replace(/^(`+|~+)/, "")
        .trim() === ""
    )
      fence = null;
    return "";
  });
}

/** Heading text as GitHub renders it for the slug: links reduced to their text, code and emphasis marks dropped. */
function headingText(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "");
}

/** The anchors a Markdown file offers: each heading's slug (repeats get -1, -2, ...) and any `<a name|id="...">`. */
export function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of withoutFences(markdown)) {
    const heading = /^ {0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      const base = headingSlug(headingText(heading[1]!));
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
    }
    for (const m of line.matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) anchors.add(m[1]!);
  }
  return anchors;
}

/** The links of a Markdown file outside code: inline `[text](target)` and reference definitions `[x]: target`. */
export function linksOf(markdown: string): Array<{ line: number; target: string }> {
  const out: Array<{ line: number; target: string }> = [];
  withoutFences(markdown).forEach((raw, i) => {
    const line = raw.replace(/`+[^`]*`+/g, (code) => " ".repeat(code.length));
    // `<target with spaces>` is the CommonMark form for a target containing spaces, in an inline link or in a
    // reference definition; otherwise the target ends at a space.
    for (const m of line.matchAll(/\]\(\s*(?:<([^<>]*)>|<?([^)\s>]*)>?)(?:\s+"[^"]*")?\s*\)/g)) out.push({ line: i + 1, target: m[1] ?? m[2]! });
    // The same `<target with spaces>` form is legal in a reference definition, and the target ends at a space only
    // when it is not in angle brackets.
    const definition = /^ {0,3}\[(?!\^)[^\]]+\]:\s*(?:<([^<>\n]*)>|<?(\S+?)>?)(?:\s+.*)?$/.exec(line);
    if (definition) out.push({ line: i + 1, target: definition[1] ?? definition[2]! });
  });
  return out;
}

const SKIPPED = /^(https?:|mailto:)/i;
/** Any other scheme (ftp:, data:, ...) is not a file link either; it is reported. */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * The problems with the links of `files` (paths relative to `root`). `read` and `exists` default to the file system;
 * the tests pass stand-ins. A link with no problem is counted in `checked`.
 */
export function checkDocsLinks(
  root: string,
  files: readonly string[],
  io: { read?: (path: string) => string | undefined; isFile?: (path: string) => boolean; exists?: (path: string) => boolean } = {},
): { problems: LinkProblem[]; checked: number } {
  const read = io.read ?? ((path: string) => (existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : undefined));
  const exists = io.exists ?? ((path: string) => existsSync(path));
  const isFile = io.isFile ?? ((path: string) => existsSync(path) && statSync(path).isFile());
  const anchorCache = new Map<string, Set<string> | undefined>();
  const anchorsAt = (path: string) => {
    if (!anchorCache.has(path)) {
      const text = read(path);
      anchorCache.set(path, text === undefined ? undefined : anchorsOf(text));
    }
    return anchorCache.get(path);
  };
  const problems: LinkProblem[] = [];
  let checked = 0;
  for (const file of files) {
    const absolute = resolve(root, file);
    const text = read(absolute);
    const name = file.replace(/\\/g, "/");
    if (text === undefined) {
      problems.push({ file: name, line: 0, link: "", why: "the file cannot be read" });
      continue;
    }
    for (const { line, target } of linksOf(text)) {
      if (SKIPPED.test(target)) continue;
      const problem = (why: string) => problems.push({ file: name, line, link: target, why });
      if (target === "") {
        problem("the link is empty");
        continue;
      }
      if (SCHEME.test(target)) {
        problem("not a relative link, and not http(s) or mailto");
        continue;
      }
      const hash = target.indexOf("#");
      let pathPart: string;
      let anchor: string | null;
      try {
        pathPart = decodeURIComponent((hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, ""));
        anchor = hash < 0 ? null : decodeURIComponent(target.slice(hash + 1));
      } catch {
        problem("a malformed %-escape");
        continue;
      }
      if (pathPart.startsWith("/")) {
        problem("a link from the site root; use a path relative to this file");
        continue;
      }
      const targetPath = pathPart === "" ? absolute : resolve(dirname(absolute), pathPart);
      if (relative(root, targetPath).startsWith("..")) {
        problem("it points outside the repository");
        continue;
      }
      if (!exists(targetPath)) {
        problem(`${relative(root, targetPath).replace(/\\/g, "/")} does not exist`);
        continue;
      }
      if (anchor !== null && anchor !== "") {
        if (!isFile(targetPath) || !/\.md$/i.test(targetPath)) {
          problem("an anchor on something that is not a Markdown file");
          continue;
        }
        const anchors = anchorsAt(targetPath);
        if (!anchors?.has(anchor.toLowerCase()) && !anchors?.has(anchor)) {
          problem(`${relative(root, targetPath).replace(/\\/g, "/")} has no heading #${anchor}`);
          continue;
        }
      }
      checked++;
    }
  }
  return { problems, checked };
}

/**
 * The files checked, relative to `root`: README.md, CONTRIBUTING.md, REVIEW.md, SECURITY.md, every .md under docs/, then
 * bricks/<id>/README.md and packages/<name>/README.md for each one that exists, each folder's READMEs sorted.
 * Nothing under node_modules or dist is read, because only those exact paths are looked up.
 */
export function docsFiles(root: string): string[] {
  const out = ["README.md", "CONTRIBUTING.md", "REVIEW.md", "SECURITY.md"].filter((f) => existsSync(join(root, f)));
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".md")) out.push(path);
    }
  };
  if (existsSync(join(root, "docs"))) walk("docs");
  for (const group of ["bricks", "packages"]) {
    if (!existsSync(join(root, group))) continue;
    const folders = readdirSync(join(root, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules" && entry.name !== "dist")
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    for (const folder of folders) {
      if (existsSync(join(root, group, folder, "README.md"))) out.push(`${group}/${folder}/README.md`);
    }
  }
  return out;
}

/** The page an agent reads (story 4.24). */
export const START_TXT = "docs/start.txt";

/** The index of the docs for language models (story 4.25), served from tangebricks.com like start.txt. */
const LLMS_TXT = "docs/llms.txt";

/** The public addresses start.txt may link to besides this repository's files on GitHub (prefixes). */
export const START_TXT_PUBLIC = [
  "https://tangebricks.com/",
  "https://nodejs.org/",
  "https://dash.cloudflare.com/",
  "https://www.npmjs.com/package/@tangebricks/",
  "http://localhost:8787/",
] as const;

const REPO_ON_GITHUB = /^https:\/\/github\.com\/tangebricks\/tangebricks\/(?:blob|tree)\/main\/([^#?]+)(?:#(.*))?$/;

/** The URLs of a plain-text file, with their line, trailing sentence punctuation dropped. */
export function urlsOf(text: string): Array<{ line: number; url: string }> {
  const out: Array<{ line: number; url: string }> = [];
  text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((line, i) => {
      for (const m of line.matchAll(/https?:\/\/[^\s<>"'`()]+/g)) out.push({ line: i + 1, url: m[0].replace(/[.,;:!?]+$/, "") });
    });
  return out;
}

/** The problems with the links of docs/start.txt (see the header); a good link is counted in `checked`. */
export function startTxtLinkProblems(root: string, file = START_TXT): { problems: LinkProblem[]; checked: number } {
  const path = join(root, file);
  if (!existsSync(path)) return { problems: [{ file, line: 0, link: "", why: "the file cannot be read" }], checked: 0 };
  const problems: LinkProblem[] = [];
  let checked = 0;
  for (const { line, url } of urlsOf(readFileSync(path, "utf8"))) {
    const problem = (why: string) => problems.push({ file, line, link: url, why });
    const inRepo = REPO_ON_GITHUB.exec(url);
    if (inRepo) {
      let target: string;
      let anchor: string | undefined;
      try {
        target = decodeURIComponent(inRepo[1]!).replace(/\/$/, "");
        anchor = inRepo[2] === undefined ? undefined : decodeURIComponent(inRepo[2]);
      } catch {
        problem("a malformed %-escape");
        continue;
      }
      const absolute = resolve(root, target);
      if (relative(root, absolute).startsWith("..")) {
        problem("it points outside the repository");
        continue;
      }
      if (!existsSync(absolute)) {
        problem(`${target} does not exist`);
        continue;
      }
      if (anchor) {
        if (!statSync(absolute).isFile() || !/\.md$/i.test(absolute)) {
          problem("an anchor on something that is not a Markdown file");
          continue;
        }
        const anchors = anchorsOf(readFileSync(absolute, "utf8"));
        if (!anchors.has(anchor.toLowerCase()) && !anchors.has(anchor)) {
          problem(`${target} has no heading #${anchor}`);
          continue;
        }
      }
      checked++;
      continue;
    }
    if (START_TXT_PUBLIC.some((prefix) => url === prefix.replace(/\/$/, "") || url.startsWith(prefix))) {
      checked++;
      continue;
    }
    problem("neither a file of this repository on GitHub (blob/main or tree/main) nor a known public address (START_TXT_PUBLIC)");
  }
  return { problems, checked };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--root");
  const root = at > 0 && process.argv[at + 1] ? resolve(process.argv[at + 1]!) : repoRoot;
  const files = docsFiles(root);
  const docs = checkDocsLinks(root, files);
  // docs/start.txt, when the root has one (story 4.24).
  const start = existsSync(join(root, START_TXT)) ? startTxtLinkProblems(root) : { problems: [], checked: 0 };
  // docs/llms.txt, the same way (story 4.25).
  const llms = existsSync(join(root, LLMS_TXT)) ? startTxtLinkProblems(root, LLMS_TXT) : { problems: [], checked: 0 };
  const problems = [...docs.problems, ...start.problems, ...llms.problems];
  if (problems.length > 0) {
    console.error(`docs:links: ${problems.length} broken link(s):`);
    for (const p of problems) console.error(`  ${p.file}:${p.line}: ${p.link}: ${p.why}`);
    process.exitCode = 1;
  } else
    console.log(
      `docs:links: ${docs.checked} relative links in ${files.length} files, ${start.checked} links in ${START_TXT} and ${llms.checked} in ${LLMS_TXT} resolve (no link is fetched).`,
    );
}
