// Story 14.18: the wiring in the app's own code, brought to a brick's new release. The assembler writes src/index.ts from
// the bricks' manifests, so what a new manifest changes there is known exactly: the app assembled with the old manifests
// against the same app with the new ones, by the same assembler. That difference (an import, a rate limit, a table in the
// workspace purge) is merged into the file the app has now (generated-merge.ts), three ways, as git merges, but more carefully: where the
// user's change and the needed one meet, or it is not clear that they do not, nothing is written and the brick is held
// back with the lines it needs. A change that reaches any other generated file (wrangler.jsonc, .dev.vars) is never merged.
import { ManifestSchema, assemble, formatIssues, upgradeAckKey } from "@tangebricks/assembler";
import type { Catalog, ProjectLock } from "@tangebricks/assembler";
import { mergeOpenApi } from "./app-openapi.ts";
import { mergeGenerated } from "./generated-merge.ts";
import type { WiringChange } from "./generated-merge.ts";

/** The generated sources that hold wiring. */
export const WIRED_FILES = ["src/index.ts", "src/privacy.generated.ts"] as const;
/** Generated files the upgrade writes its own way. */
const WRITTEN = /^(?:migrations\/.+|package\.json|project\.json)$/;
const OPENAPI = "openapi.json";
const MCP_TOOLS = "mcp-tools.json";
/** Descriptions of the app: openapi.json gets what changed, a difference in mcp-tools.json is reported. */
const DESCRIPTIONS = [OPENAPI, MCP_TOOLS];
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
      /** Operations of openapi.json that the new releases change and the user changed too: left as they are. */
      operations: string[];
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
  if (Object.keys(input.moving).length === 0) return { ok: true, files: {}, changes: {}, migrations: [], stale: [], operations: [], lock: input.lock };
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
  let operations: string[] = [];
  const ours = input.files[OPENAPI];
  if (stale.includes(OPENAPI) && ours !== undefined) {
    const merged = mergeOpenApi(ours, before.files[OPENAPI]!, after.files[OPENAPI]!);
    // Not JSON any more: it stays as it is, and is named as left behind.
    if (merged) {
      operations = merged.kept;
      if (merged.text !== ours) files[OPENAPI] = merged.text;
      stale.splice(stale.indexOf(OPENAPI), 1);
    }
  }
  return { ok: true, files, changes, migrations, stale, operations, lock: JSON.parse(after.files["project.json"]!) as ProjectLock };
}
