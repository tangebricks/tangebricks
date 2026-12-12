import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Studio's UI baseline (AD-6): one file, apps/studio-web/ui-baseline.json, holding today's known violations of the
// brand lint (scripts/lint-studio-ui.ts, per file and rule) and of the Playwright tells check
// (apps/studio-web/e2e/tells.spec.ts, per page and tell). Both checks fail when a count grows or a new pair appears, and
// the file itself may only shrink: an added entry or a raised count, compared with the file at the base revision, fails
// `pnpm lint:studio-ui`. Fixing a violation lowers the count, and `--update` (lint) or `UI_BASELINE_UPDATE=1` (tells)
// writes the lower number; neither ever adds or raises one.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const STUDIO_WEB_DIR = join(ROOT, "apps", "studio-web");
export const UI_BASELINE_PATH = join(STUDIO_WEB_DIR, "ui-baseline.json");
/** The baseline's path in git, for reading it at the base revision. */
const UI_BASELINE_GIT_PATH = "apps/studio-web/ui-baseline.json";

/** subject (a file under apps/studio-web, or a page) -> rule or tell -> count. */
export type Counts = Record<string, Record<string, number>>;

export interface UiBaseline {
  lint: Counts;
  tells: Counts;
}

const COMMENT =
  "Known Studio UI violations, generated (AD-6). lint: file -> rule -> count (pnpm lint:studio-ui). tells: page -> tell -> count " +
  "(apps/studio-web/e2e/tells.spec.ts). Counts may only shrink: fix a violation, then lower the count with " +
  "`pnpm lint:studio-ui --update` or `UI_BASELINE_UPDATE=1 npx playwright test apps/studio-web/e2e/tells.spec.ts`. Never add an entry by hand.";

/**
 * New code starts with zero baseline entries (story 7.2): files under these folders of apps/studio-web may not appear
 * in the lint section, except the legacy fallback route, which renders the legacy shell for a user with no project yet.
 * Story 7.7 added src/shell/. Story 7.11 dropped `src/routes/$.tsx`, which renders the not-found page now.
 */
const NEW_CODE_DIRS = ["src/ui/", "src/design/", "src/routes/", "src/pages/", "src/shell/"];
const LEGACY_FALLBACK_ROUTES = new Set(["src/routes/index.tsx"]);

export function isNewCodeFile(file: string): boolean {
  const f = file.replace(/\\/g, "/");
  return NEW_CODE_DIRS.some((dir) => f.startsWith(dir)) && !LEGACY_FALLBACK_ROUTES.has(f);
}

/**
 * The legacy pages' tells keys (story 7.11): each page's own URL (story 7.8), keyed by the old `/?nav=<page>` link it
 * was measured under before. A baseline written with the old keys (the base revision's, for the shrink-only check)
 * is read through `rekeyTells`.
 */
const LEGACY_TELLS_KEYS: Readonly<Record<string, string>> = {
  "/?nav=overview": "/p/$project/overview",
  "/?nav=bricks": "/p/$project/bricks",
  "/?nav=data": "/p/$project/data",
  "/?nav=workflows": "/p/$project/workflows",
  "/?nav=connections": "/p/$project/connections",
  "/?nav=history": "/p/$project/history",
  "/?nav=connected": "/o/$org/connected",
};
const LEGACY_TELLS_PAGES = new Set(Object.values(LEGACY_TELLS_KEYS));

/**
 * Pages whose tells may be baselined: the legacy pages, which still render the legacy components (until their page
 * epics). Every other page, the gallery included, starts with none.
 */
export function isLegacyTellsPage(page: string): boolean {
  return LEGACY_TELLS_PAGES.has(page);
}

/**
 * Tells counts with each old `/?nav=<page>` key moved to the page's own URL. A moved entry replaces what the URL key
 * held: `/p/$project/overview` was the bare 7.1 frame's key, a page that is retired, and the Overview measured under
 * `/?nav=overview` is what that URL shows now.
 */
export function rekeyTells(tells: Counts): Counts {
  const out: Counts = {};
  for (const [page, rules] of Object.entries(tells)) {
    if (page in LEGACY_TELLS_KEYS) continue;
    out[page] = rules;
  }
  for (const [page, rules] of Object.entries(tells)) {
    const key = LEGACY_TELLS_KEYS[page];
    if (key !== undefined) out[key] = rules;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCounts(value: unknown, section: string, errors: string[]): Counts {
  const counts: Counts = {};
  if (value === undefined) return counts;
  if (!isRecord(value)) {
    errors.push(`ui-baseline.json: "${section}" must be an object`);
    return counts;
  }
  for (const [subject, rules] of Object.entries(value)) {
    if (!isRecord(rules)) {
      errors.push(`ui-baseline.json: ${section}["${subject}"] must be an object of counts`);
      continue;
    }
    const entry: Record<string, number> = {};
    for (const [rule, n] of Object.entries(rules)) {
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
        errors.push(`ui-baseline.json: ${section}["${subject}"]["${rule}"] must be a positive integer, got ${JSON.stringify(n)}`);
        continue;
      }
      entry[rule] = n;
    }
    counts[subject] = entry;
  }
  return counts;
}

export function parseUiBaseline(text: string): { baseline: UiBaseline; errors: string[] } {
  const errors: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { baseline: { lint: {}, tells: {} }, errors: [`ui-baseline.json is not valid JSON: ${(err as Error).message}`] };
  }
  if (!isRecord(raw)) return { baseline: { lint: {}, tells: {} }, errors: ["ui-baseline.json must be an object"] };
  return { baseline: { lint: parseCounts(raw.lint, "lint", errors), tells: parseCounts(raw.tells, "tells", errors) }, errors };
}

export function readUiBaseline(path = UI_BASELINE_PATH): { baseline: UiBaseline; errors: string[]; exists: boolean } {
  if (!existsSync(path)) return { baseline: { lint: {}, tells: {} }, errors: [], exists: false };
  return { ...parseUiBaseline(readFileSync(path, "utf8")), exists: true };
}

function sortedCounts(counts: Counts): Counts {
  const out: Counts = {};
  for (const subject of Object.keys(counts).sort()) {
    const rules = counts[subject]!;
    const entry: Record<string, number> = {};
    for (const rule of Object.keys(rules).sort()) {
      if (rules[rule]! > 0) entry[rule] = rules[rule]!;
    }
    if (Object.keys(entry).length > 0) out[subject] = entry;
  }
  return out;
}

/** Sorted keys, zero counts dropped, two-space JSON: diffs stay reviewable and Prettier leaves it alone. */
export function serializeUiBaseline(baseline: UiBaseline): string {
  return `${JSON.stringify({ $comment: COMMENT, lint: sortedCounts(baseline.lint), tells: sortedCounts(baseline.tells) }, null, 2)}\n`;
}

export function writeUiBaseline(baseline: UiBaseline, path = UI_BASELINE_PATH): void {
  writeFileSync(path, serializeUiBaseline(baseline));
}

export function countBy(items: Array<{ subject: string; rule: string }>): Counts {
  const counts: Counts = {};
  for (const { subject, rule } of items) {
    const entry = (counts[subject] ??= {});
    entry[rule] = (entry[rule] ?? 0) + 1;
  }
  return counts;
}

export interface CountChange {
  subject: string;
  rule: string;
  baseline: number;
  actual: number;
}

export interface BaselineComparison {
  /** A baselined pair with more violations than its count. Fails. */
  grown: CountChange[];
  /** A pair with violations and no baseline entry. Fails. */
  added: CountChange[];
  /** A baselined pair with fewer violations than its count. Passes; the count should be lowered. */
  shrunk: CountChange[];
}

/**
 * Compares measured counts with the baseline. `subjects`, when given, limits the shrink report to the subjects that
 * were measured (the tells check measures a fixed set of pages; the lint reads every file).
 */
export function compareWithBaseline(actual: Counts, baseline: Counts, subjects?: Iterable<string>): BaselineComparison {
  const grown: CountChange[] = [];
  const added: CountChange[] = [];
  const shrunk: CountChange[] = [];
  for (const [subject, rules] of Object.entries(actual)) {
    for (const [rule, n] of Object.entries(rules)) {
      if (n <= 0) continue;
      const base = baseline[subject]?.[rule];
      if (base === undefined) added.push({ subject, rule, baseline: 0, actual: n });
      else if (n > base) grown.push({ subject, rule, baseline: base, actual: n });
    }
  }
  const measured = subjects ? new Set(subjects) : undefined;
  for (const [subject, rules] of Object.entries(baseline)) {
    if (measured && !measured.has(subject)) continue;
    for (const [rule, base] of Object.entries(rules)) {
      const n = actual[subject]?.[rule] ?? 0;
      if (n < base) shrunk.push({ subject, rule, baseline: base, actual: n });
    }
  }
  const order = (a: CountChange, b: CountChange) => a.subject.localeCompare(b.subject) || a.rule.localeCompare(b.rule);
  return { grown: grown.sort(order), added: added.sort(order), shrunk: shrunk.sort(order) };
}

/** Lowers each baselined count to the measured one (dropping pairs now at zero). Never adds a pair or raises a count. */
export function lowerBaseline(baseline: Counts, actual: Counts, subjects?: Iterable<string>): Counts {
  const measured = subjects ? new Set(subjects) : undefined;
  const out: Counts = {};
  for (const [subject, rules] of Object.entries(baseline)) {
    const entry: Record<string, number> = {};
    for (const [rule, base] of Object.entries(rules)) {
      const n = measured && !measured.has(subject) ? base : Math.min(base, actual[subject]?.[rule] ?? 0);
      if (n > 0) entry[rule] = n;
    }
    if (Object.keys(entry).length > 0) out[subject] = entry;
  }
  return out;
}

/** Entries that are new or higher in `next` than in `previous`: the baseline file may only shrink. */
export function baselineGrowth(previous: Counts, next: Counts): CountChange[] {
  const out: CountChange[] = [];
  for (const [subject, rules] of Object.entries(next)) {
    for (const [rule, n] of Object.entries(rules)) {
      const before = previous[subject]?.[rule] ?? 0;
      if (n > before) out.push({ subject, rule, baseline: before, actual: n });
    }
  }
  return out;
}

export function formatChange(kind: "grown" | "added" | "shrunk", c: CountChange, noun: string): string {
  if (kind === "added") return `  ${c.subject}  ${c.rule}: ${c.actual} new ${noun}(s), none baselined`;
  if (kind === "grown") return `  ${c.subject}  ${c.rule}: ${c.actual}, baseline allows ${c.baseline}`;
  return `  ${c.subject}  ${c.rule}: ${c.actual}, baseline still says ${c.baseline}`;
}

function git(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

/** The merge base of HEAD with `target`, or HEAD's first parent when HEAD is already on it (a push to main). */
function baseOf(target: string): string | undefined {
  const head = git(["rev-parse", "HEAD"]);
  const mergeBase = git(["merge-base", "HEAD", target]);
  if (!head || !mergeBase) return undefined;
  return mergeBase === head ? git(["rev-parse", "--verify", "HEAD^1"]) : mergeBase;
}

export interface BaseBaseline {
  /** The base revision's baseline, when there is one to compare with. */
  previous?: UiBaseline;
  /** Set when the check must fail: a named base that does not resolve or lacks the file, or a base file that does not parse. */
  error?: string;
  /** Set when the check is skipped: no base was named and no default base has the file. */
  note?: string;
}

/**
 * The baseline this one must not exceed. A base named with `--base` or `UI_BASELINE_BASE` must resolve and hold a
 * valid ui-baseline.json, or the check fails. Otherwise the defaults are tried in order: the merge base with
 * `origin/$GITHUB_BASE_REF` (the pull request's target in CI), then with `origin/main`; when none has the file (it is
 * not on main yet), the check is skipped with a note.
 */
export function loadBaseBaseline(explicit?: string): BaseBaseline {
  const read = (rev: string, label: string): BaseBaseline | undefined => {
    const text = git(["show", `${rev}:${UI_BASELINE_GIT_PATH}`]);
    if (text === undefined) return undefined;
    const { baseline, errors } = parseUiBaseline(text);
    if (errors.length > 0) return { error: `The baseline at the base revision (${label}) does not parse: ${errors.join("; ")}` };
    return { previous: baseline };
  };
  const named = explicit ?? process.env.UI_BASELINE_BASE;
  if (named) {
    const rev = git(["rev-parse", "--verify", "--quiet", `${named}^{commit}`]);
    if (!rev) return { error: `The base revision ${named} (--base or UI_BASELINE_BASE) does not resolve.` };
    return read(rev, named) ?? { error: `The base revision ${named} has no ${UI_BASELINE_GIT_PATH}.` };
  }
  const targets = [...(process.env.GITHUB_BASE_REF ? [`origin/${process.env.GITHUB_BASE_REF}`] : []), "origin/main"];
  for (const target of targets) {
    const rev = baseOf(target);
    const found = rev ? read(rev, `merge base with ${target}`) : undefined;
    if (found) return found;
  }
  return {
    note: `No baseline at the base revision (${targets.join(", ")}); the shrink-only check of the file is skipped. Set UI_BASELINE_BASE (for example ui/studio-redesign) to compare with a branch that has it.`,
  };
}
