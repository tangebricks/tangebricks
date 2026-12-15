// Story 4.16: where `tangebricks eject` reads the first-party (@tangebricks/*) packages from.
//
// Inside a checkout of the repository (the "repository" source) it reads the workspace's packages/ and bricks/, the
// lockfile and the publish list, as it always has. A CLI installed from npm has no repository around it, so the build
// bakes a release index into the published CLI (dist/release/index.json, written by scripts/build-release.ts): every
// published package at the version this release pins, with its exports, dependencies and peers; for each source file its
// exports reach, the modules it imports and the settings it reads (never the source itself); the lockfile's resolved
// third-party versions; the licence and notice; and the publish list. The preset blueprints ship beside it
// (dist/release/presets/). Eject asks the same questions of either source, so an app ejected from an npm install is the
// app ejected from the repository (registry mode). `--vendor` needs the packages' sources, so it needs the repository.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { SOURCE_FILE, escapes, exportTarget, importSpecifiers, isRelative, isRuntimeModule, packageNameOf, resolveRelative } from "./imports.ts";
import { parseLockImporters } from "./lockfile.ts";
import type { LockVersions } from "./lockfile.ts";
import { publishList } from "./publish-list.ts";
import { FIRST_PARTY_SCOPE } from "./self-check.ts";

export interface PackageJson {
  name: string;
  version?: string;
  license?: string;
  exports?: unknown;
  main?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface FirstPartyPackage {
  name: string;
  /** Repo-relative folder with forward slashes, as the lockfile names it. */
  rel: string;
  json: PackageJson;
  /** The package's folder on disk (repository source only). */
  dir?: string;
}

export interface FirstPartySource {
  /** "repository": a checkout of the repository; "release": the index a CLI installed from npm carries. */
  kind: "repository" | "release";
  /** The folder the source was read from (the repository root, or the release folder). */
  root: string;
  packages: Map<string, FirstPartyPackage>;
  /** Whether the package has this file (package-relative, forward slashes). */
  hasFile(pkg: FirstPartyPackage, file: string): boolean;
  /** The module specifiers a source file of the package names. */
  imports(pkg: FirstPartyPackage, file: string): string[];
  /** The environment settings a source file of the package reads (see `envReads`). */
  envReads(pkg: FirstPartyPackage, file: string): string[];
  /** A file's text, for --vendor (repository source only). */
  readText(pkg: FirstPartyPackage, file: string): string;
  /** The names of the published packages. */
  published(): string[];
  lockVersions(): LockVersions;
  license(): string;
  notice(): string | undefined;
}

/** Where workspace packages that may be ejected live (apps never are). */
const PACKAGE_FOLDERS = ["packages", "bricks"];
/** The release index's file name inside the release folder, and the presets folder beside it. */
export const RELEASE_INDEX = "index.json";
export const RELEASE_PRESETS = "presets";
const RELEASE_INDEX_VERSION = 1;

const ENV_READ = /\benv\??\.([A-Z][A-Z0-9_]+)\b|\benv\??\.?\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]|["'](PX_[A-Z0-9_]+)["']/g;

/** The environment settings a source text reads (`env.NAME`, `env["NAME"]`, or a `"PX_*"` name), in order found. */
export function envReads(text: string): string[] {
  return [...text.matchAll(ENV_READ)].map((m) => (m[1] ?? m[2] ?? m[3])!);
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** Whether `root` is a checkout of this repository (its workspace file and the command line's own package). */
export function isRepository(root: string): boolean {
  return isFile(join(root, "pnpm-workspace.yaml")) && isFile(join(root, "packages", "cli", "package.json"));
}

/** Every first-party package of the repository under packages/ and bricks/, by name. */
function workspacePackages(repoRoot: string): Map<string, FirstPartyPackage> {
  const out = new Map<string, FirstPartyPackage>();
  for (const folder of PACKAGE_FOLDERS) {
    const base = join(repoRoot, folder);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base).sort()) {
      const file = join(base, entry, "package.json");
      if (!existsSync(file)) continue;
      const pkg = JSON.parse(readFileSync(file, "utf8")) as PackageJson;
      if (typeof pkg.name === "string" && pkg.name.startsWith(FIRST_PARTY_SCOPE))
        out.set(pkg.name, { name: pkg.name, dir: join(base, entry), rel: `${folder}/${entry}`, json: pkg });
    }
  }
  return out;
}

/** The repository as a source: the workspace, its lockfile and its publish list, read from disk. */
export function repositorySource(repoRoot: string): FirstPartySource {
  const packages = workspacePackages(repoRoot);
  const at = (pkg: FirstPartyPackage, file: string) => join(pkg.dir ?? join(repoRoot, pkg.rel), file);
  const readText = (pkg: FirstPartyPackage, file: string) => readFileSync(at(pkg, file), "utf8");
  return {
    kind: "repository",
    root: repoRoot,
    packages,
    hasFile: (pkg, file) => isFile(at(pkg, file)),
    imports: (pkg, file) => importSpecifiers(readText(pkg, file)),
    envReads: (pkg, file) => envReads(readText(pkg, file)),
    readText,
    published: () => publishList(repoRoot).map((p) => p.name),
    lockVersions: () => {
      const lockPath = join(repoRoot, "pnpm-lock.yaml");
      return existsSync(lockPath) ? parseLockImporters(readFileSync(lockPath, "utf8")) : new Map();
    },
    license: () => readFileSync(join(repoRoot, "LICENSE"), "utf8"),
    notice: () => (existsSync(join(repoRoot, "NOTICE")) ? readFileSync(join(repoRoot, "NOTICE"), "utf8") : undefined),
  };
}

/** What the release index records of one source file: the modules it imports and the settings it reads. */
interface ReleaseFile {
  imports: string[];
  env: string[];
}

export interface ReleaseIndex {
  version: number;
  packages: Array<{ name: string; rel: string; json: PackageJson; files: Record<string, ReleaseFile | null> }>;
  published: string[];
  /** The lockfile's importers: workspace folder -> dependency -> exact version. */
  lock: Record<string, Record<string, string>>;
  license: string;
  notice?: string;
}

const pick = (json: PackageJson): PackageJson => {
  const { name, version, license, exports, main, dependencies, peerDependencies } = json;
  return JSON.parse(JSON.stringify({ name, version, license, exports, main, dependencies, peerDependencies })) as PackageJson;
};

/**
 * The release index of the repository at `repoRoot`: every published package, and each file its `exports` (and `main`)
 * reach through relative imports and imports of its own name, followed as eject follows them. A non-source file (JSON)
 * is recorded as `null`: it exists, and imports nothing.
 */
export function buildReleaseIndex(repoRoot: string): ReleaseIndex {
  const repo = repositorySource(repoRoot);
  const published = repo.published();
  const packages: ReleaseIndex["packages"] = [];
  for (const name of [...published].sort()) {
    const pkg = repo.packages.get(name);
    if (!pkg) throw new Error(`${name} is on the publish list but is not a package under packages/ or bricks/`);
    const files: Record<string, ReleaseFile | null> = {};
    const exportsField = pkg.json.exports;
    const subpaths =
      exportsField && typeof exportsField === "object" && Object.keys(exportsField).some((k) => k.startsWith(".")) ? Object.keys(exportsField) : ["."];
    const queue = subpaths.flatMap((subpath) => exportTarget(pkg.json, subpath) ?? []);
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (Object.hasOwn(files, file) || escapes(file) || !repo.hasFile(pkg, file)) continue;
      if (!SOURCE_FILE.test(file)) {
        files[file] = null;
        continue;
      }
      const imports = repo.imports(pkg, file);
      files[file] = { imports, env: [...new Set(repo.envReads(pkg, file))] };
      for (const spec of imports) {
        if (isRuntimeModule(spec)) continue;
        if (isRelative(spec)) {
          const found = resolveRelative(file, spec, (p) => !escapes(p) && repo.hasFile(pkg, p));
          if (found !== undefined && !escapes(found)) queue.push(found);
        } else if (packageNameOf(spec).name === name) {
          const target = exportTarget(pkg.json, packageNameOf(spec).subpath);
          if (target) queue.push(target);
        }
      }
    }
    packages.push({ name, rel: pkg.rel, json: pick(pkg.json), files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) });
  }
  const lock = Object.fromEntries([...repo.lockVersions()].map(([importer, deps]) => [importer, Object.fromEntries(deps)]));
  const notice = repo.notice();
  return { version: RELEASE_INDEX_VERSION, packages, published: [...published].sort(), lock, license: repo.license(), ...(notice ? { notice } : {}) };
}

/** A release index as a source. Only the files it records exist; --vendor is refused before any text is read. */
export function releaseSource(index: ReleaseIndex, root = ""): FirstPartySource {
  if (index.version !== RELEASE_INDEX_VERSION)
    throw new Error(`the release index is version ${index.version}, this command line reads ${RELEASE_INDEX_VERSION}`);
  const byName = new Map(index.packages.map((p) => [p.name, p]));
  const packages = new Map<string, FirstPartyPackage>(index.packages.map((p) => [p.name, { name: p.name, rel: p.rel, json: p.json }]));
  const entry = (pkg: FirstPartyPackage, file: string) => byName.get(pkg.name)?.files[file];
  return {
    kind: "release",
    root,
    packages,
    hasFile: (pkg, file) => Object.hasOwn(byName.get(pkg.name)?.files ?? {}, file),
    imports: (pkg, file) => entry(pkg, file)?.imports ?? [],
    envReads: (pkg, file) => entry(pkg, file)?.env ?? [],
    readText: (pkg) => {
      throw new Error(`${pkg.name}: the command line installed from npm carries no package sources`);
    },
    published: () => index.published,
    lockVersions: () => new Map(Object.entries(index.lock).map(([importer, deps]) => [importer, new Map(Object.entries(deps))])),
    license: () => index.license,
    notice: () => index.notice,
  };
}

/**
 * The source eject reads: the repository when `repoRoot` is a checkout of it, otherwise the release index in
 * `releaseDir` (a CLI installed from npm). A string is the problem.
 */
export function firstPartySource(repoRoot: string, releaseDir: string): FirstPartySource | string {
  if (isRepository(repoRoot)) return repositorySource(repoRoot);
  const file = join(releaseDir, RELEASE_INDEX);
  if (!isFile(file))
    return `no repository at ${repoRoot} and no release index at ${file}: reinstall @tangebricks/cli, or run it from a checkout of the repository`;
  try {
    return releaseSource(JSON.parse(readFileSync(file, "utf8")) as ReleaseIndex, releaseDir);
  } catch (error) {
    return `the release index at ${file} cannot be read (${(error as Error).message}): reinstall @tangebricks/cli`;
  }
}

/** The folder preset names are looked up in: presets/ of the repository, or the presets the release carries. */
export function presetsDir(repoRoot: string, releaseDir: string): string {
  return isRepository(repoRoot) ? join(repoRoot, "presets") : join(releaseDir, RELEASE_PRESETS);
}

/** The preset names in a presets folder, sorted. */
export function presetNames(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".blueprint.json"))
    .map((f) => f.slice(0, -".blueprint.json".length))
    .sort();
}
