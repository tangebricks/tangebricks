// Story 4.31: what `pnpm upgrade:check` (scripts/upgrade-check.ts) makes and checks, as plain functions the offline
// tests call: a fixture release of a published package (its staged copy with a new version, a CHANGELOG section and,
// for a patch, one additive migration), and the file hashes that show a run changed nothing.
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

export interface FixtureRelease {
  version: string;
  notes: string;
  /** A migration the release adds: file name (under migrations/) and SQL. */
  migration?: { file: string; sql: string };
  /** The hono the release is built with, when it differs from the staged copy's (story 14.16). */
  hono?: string;
}

/**
 * Copies a staged package (`stage`, as registry-check stages it for publishing) to `out` as `release`: package.json's
 * and brick.manifest.json's version, a CHANGELOG section on top, and the migration listed last in the manifest.
 */
export function makeFixtureRelease(stage: string, out: string, release: FixtureRelease): void {
  rmSync(out, { recursive: true, force: true });
  cpSync(stage, out, { recursive: true });
  const pkgPath = join(out, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string; dependencies?: Record<string, string> };
  pkg.version = release.version;
  if (release.hono) pkg.dependencies = { ...pkg.dependencies, hono: release.hono };
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  const manifestPath = join(out, "brick.manifest.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string; migrations?: string[]; npmDependencies?: Record<string, string> };
    manifest.version = release.version;
    if (release.hono) manifest.npmDependencies = { ...manifest.npmDependencies, hono: release.hono };
    if (release.migration) {
      manifest.migrations = [...(manifest.migrations ?? []), `migrations/${release.migration.file}`];
      writeFileSync(join(out, "migrations", release.migration.file), release.migration.sql);
    }
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  } else if (release.migration) throw new Error(`${stage} is not a brick: a fixture migration needs a brick manifest`);
  const changelogPath = join(out, "CHANGELOG.md");
  const changelog = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : "# Changelog\n";
  const section = `## ${release.version} — ${release.notes}\n\n- A fixture release made by upgrade:check; never published to npm.\n\n`;
  const at = changelog.indexOf("\n## ");
  writeFileSync(changelogPath, at === -1 ? `${changelog.trimEnd()}\n\n${section}` : `${changelog.slice(0, at + 1)}${section}${changelog.slice(at + 1)}`);
}

/** Every file of an app (node_modules, .wrangler and dist aside) with its sha256. */
export function appHashes(dir: string, sub = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(dir, sub))) {
    if (["node_modules", ".wrangler", "dist", ".git"].includes(name)) continue;
    const rel = sub ? `${sub}/${name}` : name;
    if (statSync(join(dir, rel)).isDirectory()) Object.assign(out, appHashes(dir, rel));
    else
      out[rel] = createHash("sha256")
        .update(readFileSync(join(dir, rel)))
        .digest("hex");
  }
  return out;
}

/** The files whose hash differs between two appHashes results (added, removed or changed), sorted. */
export function changedFiles(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((p) => before[p] !== after[p]).sort();
}

/**
 * What an applied patch must have changed and nothing else: package.json, project.json, src/index.ts (MIGRATIONS),
 * package-lock.json and one new migration `<NNNN>_<brick>__<file>`; the problems, empty when it holds.
 */
export function patchChangeProblems(changed: readonly string[], brick: string, file: string): string[] {
  const migrations = changed.filter((p) => p.startsWith("migrations/"));
  // npm install rewrites package-lock.json too.
  const others = changed.filter((p) => !p.startsWith("migrations/") && p !== "package-lock.json");
  const problems: string[] = [];
  if (others.join(",") !== "package.json,project.json,src/index.ts")
    problems.push(`changed ${others.join(", ") || "nothing"}, not package.json, project.json and src/index.ts`);
  if (migrations.length !== 1 || !new RegExp(`^migrations/\\d{4}_${brick}__${file.replace(".", "\\.")}$`).test(migrations[0]!))
    problems.push(`new migrations ${migrations.join(", ") || "none"}, not one migrations/<NNNN>_${brick}__${file}`);
  return problems;
}
