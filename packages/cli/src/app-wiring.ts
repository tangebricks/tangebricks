// Story 14.18: the wiring in the app's own code, brought to a brick's new release. The assembler writes src/index.ts from
// the bricks' manifests, so what a new manifest changes there is known exactly: the app assembled with the old manifests
// against the same app with the new ones, by the same assembler. That difference (an import, a rate limit, a table in the
// workspace purge) is merged into the file the app has now, three ways, as git merges. Lines the user changed stay; where
// their change and the needed one meet, nothing is written and the brick is held back with the lines it needs. A change
// that reaches any other generated file (wrangler.jsonc, .dev.vars) is never merged.
import { ManifestSchema, assemble, formatIssues, upgradeAckKey } from "@tangebricks/assembler";
import type { Catalog, ProjectLock } from "@tangebricks/assembler";

export const ENTRY = "src/index.ts";
/** The generated sources that hold wiring. */
export const WIRED_FILES = [ENTRY, "src/privacy.generated.ts"] as const;
/** Generated files that differ between releases and are not wiring: the upgrade writes them its own way or reports them. */
const NOT_WIRING = /^(?:migrations\/.+|openapi\.json|mcp-tools\.json|package\.json|project\.json)$/;
/** The largest comparison made (lines or words of one side times the other's). */
const MAX_CELLS = 16_000_000;

/** For each item of `a`, the index of the item of `b` it is matched with in a longest common subsequence, or -1. */
function matches(a: readonly string[], b: readonly string[]): Int32Array | undefined {
  const out = new Int32Array(a.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) out[start] = start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) out[--endA] = --endB;
  const [n, m] = [endA - start, endB - start];
  if (n * m > MAX_CELLS) return undefined;
  const width = m + 1;
  const length = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      length[i * width + j] =
        a[start + i] === b[start + j] ? length[(i + 1) * width + j + 1]! + 1 : Math.max(length[(i + 1) * width + j]!, length[i * width + j + 1]!);
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[start + i] === b[start + j]) out[start + i++] = start + j++;
    else if (length[(i + 1) * width + j]! >= length[i * width + j + 1]!) i++;
    else j++;
  }
  return out;
}

/** One change between two releases' generated text: the lines it takes out and puts in. */
export interface WiringChange {
  remove: string[];
  add: string[];
}

function changeOf(base: readonly string[], theirs: readonly string[]): WiringChange {
  const matched = matches(base, theirs);
  if (!matched) return { remove: [...base], add: [...theirs] };
  const kept = new Set(matched);
  return { remove: base.filter((_, i) => matched[i] === -1), add: theirs.filter((_, i) => !kept.has(i)) };
}

/** Whether the user already made the change: every line it adds is there, in order, and none it removes. */
function alreadyMade(change: WiringChange, ours: readonly string[]): boolean {
  let at = 0;
  for (const line of change.add) {
    at = ours.indexOf(line, at) + 1;
    if (at === 0) return false;
  }
  return change.remove.every((line) => !ours.includes(line));
}

const words = (lines: readonly string[]) => lines.join("\n").match(/\s*(?:\w+|[^\w\s])|\s+$/g) ?? [];

interface Merged {
  items: string[];
  /** What was merged in, and what could not be. */
  changes: WiringChange[];
  conflicts: WiringChange[];
}

/**
 * `ours` with the changes from `base` to `theirs`. Between two items all three share, a side that did not change takes the
 * other's; when both changed, `refine` may settle it, else it is a conflict and ours stays.
 */
function merge(
  base: readonly string[],
  theirs: readonly string[],
  ours: readonly string[],
  refine: (base: string[], theirs: string[], ours: string[]) => string[] | undefined,
): Merged {
  const inTheirs = matches(base, theirs);
  const inOurs = matches(base, ours);
  if (!inTheirs || !inOurs) return { items: [...ours], changes: [], conflicts: [changeOf(base, theirs)] };
  const out: Merged = { items: [], changes: [], conflicts: [] };
  let [b, t, o] = [0, 0, 0];
  for (let i = 0; i <= base.length; i++) {
    const end = i === base.length;
    if (!end && (inTheirs[i] === -1 || inOurs[i] === -1)) continue;
    const [tEnd, oEnd] = end ? [theirs.length, ours.length] : [inTheirs[i]!, inOurs[i]!];
    const [cb, ct, co] = [base.slice(b, i), theirs.slice(t, tEnd), ours.slice(o, oEnd)];
    const same = (x: string[], y: string[]) => x.length === y.length && x.every((item, k) => item === y[k]);
    if (same(cb, ct) || same(ct, co)) out.items.push(...co);
    else {
      const change = changeOf(cb, ct);
      const merged = same(cb, co) ? ct : refine(cb, ct, co);
      if (merged) {
        out.items.push(...merged);
        if (!same(merged, co)) out.changes.push(change);
      } else {
        out.items.push(...co);
        out.conflicts.push(change);
      }
    }
    if (!end) out.items.push(ours[oEnd]!);
    [b, t, o] = [i + 1, tEnd + 1, oEnd + 1];
  }
  return out;
}

/** The user's text with a generated change merged in, by lines and, within lines both sides changed, by words. */
export function mergeGenerated(base: string, theirs: string, ours: string): { text: string; changes: WiringChange[]; conflicts: WiringChange[] } {
  // A checkout with Windows line ends throughout is compared and written back as one.
  const windows = ours.includes("\r\n") && !/(?:^|[^\r])\n/.test(ours);
  const text = windows ? ours.replaceAll("\r\n", "\n") : ours;
  const merged = merge(base.split("\n"), theirs.split("\n"), text.split("\n"), (b, t, o) => {
    if (alreadyMade(changeOf(b, t), o)) return o;
    const byWord = merge(words(b), words(t), words(o), () => undefined);
    return byWord.conflicts.length === 0 ? byWord.items.join("").split("\n") : undefined;
  });
  const out = merged.items.join("\n");
  return { text: windows ? out.replaceAll("\n", "\r\n") : out, changes: merged.changes, conflicts: merged.conflicts };
}

/** A brick at one version: its manifest as its package has it, and its migrations by path. */
export interface BrickRelease {
  manifest: unknown;
  files: Record<string, string>;
}

export interface WiringInput {
  lock: ProjectLock;
  /** src/entities.json: the tables the app declares. */
  entities: unknown;
  /** The app's files now, by path; a wired file it no longer has is left out. */
  files: Record<string, string>;
  /** Every brick of project.json, by id, at the version the app has. */
  installed: Record<string, BrickRelease>;
  /** The bricks that move, at their new release. */
  moving: Record<string, BrickRelease>;
}

export type WiringResult =
  | {
      ok: true;
      /** The files that change, with the wiring merged in. */
      files: Record<string, string>;
      changes: Record<string, WiringChange[]>;
      /** project.json as the new release assembles it: a moved brick's capabilities and settings. */
      lock: ProjectLock;
    }
  /** `assembled` is false when the app does not assemble with the new releases at all. */
  | { ok: false; assembled: boolean; problems: string[] };

/** The MIGRATIONS list and the build hash follow from the versions alone; the upgrade keeps the app's own. */
const VERSIONED = [/^const MIGRATIONS\b[^\n]*(?:\[\];|\[\n[\s\S]*?\n\];)$/m, /^const BUILD_SHA = "[^"\n]*";$/m];

function assembled(
  input: WiringInput,
  bricks: Record<string, BrickRelease>,
  previous?: ProjectLock,
): { files: Record<string, string> } | { problems: string[] } {
  const { lock } = input;
  const catalog = { bricks: {} } as Catalog;
  for (const [id, release] of Object.entries(bricks)) {
    const manifest = ManifestSchema.safeParse(release.manifest);
    if (!manifest.success) return { problems: formatIssues(manifest.error, `${id}: `) };
    // Third-party versions reach only package.json, which the upgrade writes its own way; bricks of two releases can name
    // two versions of hono, which the assembler refuses in a new app.
    catalog.bricks[id] = { manifest: { ...manifest.data, npmDependencies: {} }, files: release.files };
  }
  const blueprint = {
    project: lock.project,
    identity: lock.identity,
    bricks: (lock.bricks ?? []).map((b) => ({ id: b.id, config: b.settings ?? {} })),
    ...(input.entities === undefined ? {} : { entities: input.entities }),
    ...(lock.workflows === undefined ? {} : { workflows: lock.workflows }),
    ...(lock.secretRefs === undefined ? {} : { secretRefs: lock.secretRefs }),
  };
  // The app ran the old release, so a setting that keeps its old behaviour on an upgrade does (consent for a major is
  // the upgrade command's to ask).
  const acknowledged = Object.values(catalog.bricks).map((b) => upgradeAckKey(b.manifest.id, b.manifest.version));
  const result = assemble(blueprint, catalog, previous ? { previousLock: previous, acknowledgeUpgrades: acknowledged } : undefined);
  return result.ok ? { files: result.files } : { problems: result.errors };
}

/** The app's wiring for the bricks that move, or why it cannot be written. */
export function planWiring(input: WiringInput): WiringResult {
  if (Object.keys(input.moving).length === 0) return { ok: true, files: {}, changes: {}, lock: input.lock };
  const before = assembled(input, input.installed);
  if ("problems" in before) return { ok: false, assembled: false, problems: before.problems.map((p) => `the app cannot be assembled from project.json: ${p}`) };
  const after = assembled(input, { ...input.installed, ...input.moving }, input.lock);
  if ("problems" in after) return { ok: false, assembled: false, problems: after.problems.map((p) => `the app does not assemble with it: ${p}`) };

  const problems: string[] = [];
  const wired: ReadonlySet<string> = new Set(WIRED_FILES);
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)]))
    if (!wired.has(path) && !NOT_WIRING.test(path) && before.files[path] !== after.files[path]) problems.push(`it needs a change in ${path}`);
  const dependencies = (files: Record<string, string>) =>
    Object.keys((JSON.parse(files["package.json"]!) as { dependencies: Record<string, string> }).dependencies);
  const had = new Set(dependencies(before.files));
  for (const name of dependencies(after.files)) if (!had.has(name)) problems.push(`its wiring imports ${name}, which the app does not install`);

  const files: Record<string, string> = {};
  const changes: Record<string, WiringChange[]> = {};
  for (const path of WIRED_FILES) {
    const ours = input.files[path];
    const base = before.files[path];
    let theirs = after.files[path];
    if (ours === undefined || base === undefined || theirs === undefined) continue;
    for (const pattern of VERSIONED) {
      const kept = pattern.exec(base)?.[0];
      if (kept !== undefined) theirs = theirs.replace(pattern, () => kept);
    }
    const merged = mergeGenerated(base, theirs, ours);
    for (const c of merged.conflicts)
      problems.push(
        [`${path} was changed where it needs this:`, ...c.remove.map((line) => `- ${line.trim()}`), ...c.add.map((line) => `+ ${line.trim()}`)].join("\n"),
      );
    if (merged.text === ours) continue;
    files[path] = merged.text;
    changes[path] = merged.changes;
  }
  if (problems.length > 0) return { ok: false, assembled: true, problems };
  return { ok: true, files, changes, lock: JSON.parse(after.files["project.json"]!) as ProjectLock };
}
