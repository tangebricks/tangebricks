// Story 14.18: the wiring in the app's own code, brought to a brick's new release. The assembler writes src/index.ts from
// the bricks' manifests, so what a new manifest changes there is known exactly: the app assembled with the old manifests
// against the same app with the new ones, by the same assembler. That difference (an import, a rate limit, a table in the
// workspace purge) is merged into the file the app has now, three ways, as git merges. Lines the user changed stay; where
// their change and the needed one meet, nothing is written and the brick is held back with the lines it needs. A change
// that reaches any other generated file (wrangler.jsonc, .dev.vars) is never merged.
import { ManifestSchema, assemble, formatIssues, upgradeAckKey } from "@tangebricks/assembler";
import type { Catalog, ProjectLock } from "@tangebricks/assembler";

/** The generated sources that hold wiring. */
export const WIRED_FILES = ["src/index.ts", "src/privacy.generated.ts"] as const;
/** Generated files the upgrade writes its own way. */
const WRITTEN = /^(?:migrations\/.+|package\.json|project\.json)$/;
/** Descriptions of the app that are not regenerated: a difference is reported. */
const DESCRIPTIONS = ["openapi.json", "mcp-tools.json"];
const MCP_TOOLS = "mcp-tools.json";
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

/** Whether the user already made the change: every line it adds is there, in order, and none it removes, however indented. */
function alreadyMade(change: WiringChange, theirs: readonly string[]): boolean {
  const ours = theirs.map((line) => line.trim());
  let at = 0;
  for (const line of change.add) {
    at = ours.indexOf(line.trim(), at) + 1;
    if (at === 0) return false;
  }
  return change.remove.every((line) => !ours.includes(line.trim()));
}

/** The same within a line: what it adds stands together in ours (`, guard: guard`), and it removes nothing. */
function alreadyWritten(base: readonly string[], theirs: readonly string[], ours: readonly string[]): boolean {
  const { remove, add } = changeOf(base, theirs);
  const wanted = add.map((word) => word.trim());
  const have = ours.map((word) => word.trim());
  return remove.length === 0 && wanted.length > 1 && have.some((_, i) => wanted.every((word, k) => have[i + k] === word));
}

const NAMED_IMPORT = /^import (type )?\{ ([^}]*) \} from "([^"]+)";$/;

/**
 * Imports are sets of names, so two changes to one never meet: the names the release adds or drops, in the user's own
 * import of that module, however it is laid out. Undefined when these are not all imports, or the user has none to change.
 */
function mergeImports(base: readonly string[], theirs: readonly string[], ours: readonly string[]): string[] | undefined {
  const { remove, add } = changeOf(base, theirs);
  const read = (lines: readonly string[]) => {
    const out = new Map<string, string[]>();
    for (const line of lines) {
      const m = NAMED_IMPORT.exec(line);
      if (!m) return undefined;
      out.set(`${m[1] ?? ""}${m[3]}`, m[2]!.split(", "));
    }
    return out;
  };
  const [before, after] = [read(remove), read(add)];
  if (!before || !after) return undefined;
  let text = ours.join("\n");
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const [had, needs] = [before.get(key) ?? [], after.get(key) ?? []];
    const module = key.replace(/^type /, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const own = new RegExp(`(import\\s*${key.startsWith("type ") ? "type\\s*" : ""}\\{)([^}]*)(\\}\\s*from\\s*["']${module}["'])`).exec(text);
    if (!own) return undefined;
    const names = own[2]!
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    const missing = needs.filter((name) => !had.includes(name) && !names.includes(name));
    const dropped = had.filter((name) => !needs.includes(name) && names.includes(name));
    if (missing.length === 0 && dropped.length === 0) continue;
    const next = [...names.filter((name) => !dropped.includes(name)), ...missing];
    const list = own[2]!.includes("\n") ? `\n${next.map((name) => `  ${name},\n`).join("")}` : ` ${next.join(", ")} `;
    text = `${text.slice(0, own.index)}${own[1]}${list}${own[3]}${text.slice(own.index + own[0].length)}`;
  }
  return text.split("\n");
}

/** What a line is about: the functions it calls and the paths it names. A merge within lines needs them all still there. */
const subjects = (lines: readonly string[]) => lines.join("\n").match(/\w+(?=\()|["'][^"'\s]*\/[^"'\s]*["']/g) ?? [];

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
      const merged = same(cb, co) ? ct : refine(cb, ct, co);
      if (merged) {
        out.items.push(...merged);
        if (!same(merged, co)) out.changes.push(changeOf(co, merged));
      } else {
        out.items.push(...co);
        out.conflicts.push(changeOf(cb, ct));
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
    const imports = mergeImports(b, t, o);
    if (imports) return imports;
    const left: readonly string[] = subjects(o);
    if (!subjects(b).every((subject) => left.includes(subject))) return undefined;
    const byWord = merge(words(b), words(t), words(o), (bw, tw, ow) => (alreadyWritten(bw, tw, ow) ? ow : undefined));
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
  /** The app's files now, by path; one it no longer has is left out. */
  files: Record<string, string>;
  /** The migrations the app has, as `<brick>__<file>`. */
  migrations: ReadonlySet<string>;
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
      /** The app's own tables the wiring needs (the rate limiter's counters, say), as migrations to add. */
      migrations: Array<{ key: string; sql: string }>;
      /** The descriptions of the app that the new releases change and nothing regenerates. */
      stale: string[];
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

function toolNames(text: string | undefined): string[] {
  try {
    return ((JSON.parse(text ?? "{}") as { tools?: Array<{ name: string }> }).tools ?? []).map((tool) => tool.name);
  } catch {
    return [];
  }
}

/** The app's wiring for the bricks that move, or why it cannot be written. */
export function planWiring(input: WiringInput): WiringResult {
  if (Object.keys(input.moving).length === 0) return { ok: true, files: {}, changes: {}, migrations: [], stale: [], lock: input.lock };
  const before = assembled(input, input.installed);
  if ("problems" in before) return { ok: false, assembled: false, problems: before.problems.map((p) => `the app cannot be assembled from project.json: ${p}`) };
  const after = assembled(input, { ...input.installed, ...input.moving }, input.lock);
  if ("problems" in after) return { ok: false, assembled: false, problems: after.problems.map((p) => `the app does not assemble with it: ${p}`) };

  const problems: string[] = [];
  const wired: ReadonlySet<string> = new Set(WIRED_FILES);
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)]))
    if (!wired.has(path) && !WRITTEN.test(path) && !DESCRIPTIONS.includes(path) && before.files[path] !== after.files[path])
      problems.push(`it needs a change in ${path}`);
  const dependencies = (files: Record<string, string>) =>
    Object.keys((JSON.parse(files["package.json"]!) as { dependencies: Record<string, string> }).dependencies);
  const had = new Set(dependencies(before.files));
  for (const name of dependencies(after.files)) if (!had.has(name)) problems.push(`its wiring imports ${name}, which the app does not install`);

  // Tools an MCP client is offered: one the release takes back must not stay on the list, and a list must exist.
  const stale = DESCRIPTIONS.filter((path) => before.files[path] !== after.files[path]);
  const ownTools = toolNames(input.files[MCP_TOOLS]);
  if (after.files[MCP_TOOLS] !== undefined && input.files[MCP_TOOLS] === undefined && stale.includes(MCP_TOOLS))
    problems.push(`it needs ${MCP_TOOLS}, which the app does not have`);
  const offered = toolNames(after.files[MCP_TOOLS]);
  const withdrawn = toolNames(before.files[MCP_TOOLS]).filter((name) => !offered.includes(name) && ownTools.includes(name));
  if (withdrawn.length > 0) problems.push(`it no longer offers these MCP tools: ${withdrawn.join(", ")}. Take them out of ${MCP_TOOLS}`);
  // A table of the app itself, which no brick's package carries.
  const keyOf = (path: string) => path.replace(/^migrations\/\d+_/, "");
  const migrations = Object.entries(after.files)
    .filter(([path]) => /^migrations\/\d+_shell__/.test(path) && !input.migrations.has(keyOf(path)))
    .map(([path, sql]) => ({ key: keyOf(path), sql }));

  const files: Record<string, string> = {};
  const changes: Record<string, WiringChange[]> = {};
  for (const path of WIRED_FILES) {
    const ours = input.files[path];
    const base = before.files[path];
    let theirs = after.files[path];
    if (base === undefined || theirs === undefined || base === theirs) continue;
    if (ours === undefined) {
      problems.push(`${path} is missing, and the new release changes it: put it back (from git, or from a fresh app), then run the upgrade again`);
      continue;
    }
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
  return { ok: true, files, changes, migrations, stale, lock: JSON.parse(after.files["project.json"]!) as ProjectLock };
}
