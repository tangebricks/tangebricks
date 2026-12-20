// The ejected folder's self-check. An eject fails unless every path in the folder stays inside it: no `workspace:`
// dependency, no `file:` dependency or relative import that climbs out, every first-party package resolved from vendor/
// (--vendor) or declared at one exact version and installed from the registry (story 4.3, the default; then the folder
// has no vendor/), every third-party package declared at an exact version, and no generated "do not edit" header left behind.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { isExactVersion } from "./lockfile.ts";
import { SOURCE_FILE, escapes, exportTarget, importSpecifiers, isRelative, isRuntimeModule, packageNameOf, resolveRelative } from "./imports.ts";

/** Where the vendored first-party packages live in an ejected folder. */
export const VENDOR_DIR = "vendor";
/** The scope of this repository's first-party packages. */
export const FIRST_PARTY_SCOPE = "@tangebricks/";
/** Text the generated headers carried that must not survive an eject. */
const FORBIDDEN_HEADER_TEXT = ["Do not edit", "Assembled by @tangebricks/assembler", "Emitted by @tangebricks/assembler"];
/**
 * SQL migrations are kept byte for byte: the app's readiness check compares each one's sha256 with the one the database
 * recorded when it ran, so a rewritten comment would read as a changed migration. Their "do not edit" stays true: change a
 * schema that has run with a new migration.
 */
const MIGRATION_FILE = /(?:^|\/)migrations\/[^/]+\.sql$/;
/** Folders that hold browser assets (served as they are, never bundled into the Worker). */
const ASSET_DIR = "public/";

interface PackageJson {
  name?: string;
  exports?: unknown;
  main?: unknown;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface SelfCheckOptions {
  /** Text that must not appear in any file, compared case-insensitively (see `pathSpellings`). */
  forbiddenPaths?: string[];
  /**
   * Where the first-party packages must come from. Unset, it is read from the folder: "registry" when the root
   * package.json names any @tangebricks/* package other than by a `file:` path, otherwise "vendor".
   */
  mode?: "registry" | "vendor";
}

/** Whether a folder's root package.json takes its first-party packages from the registry (story 4.3) rather than vendor/. */
function registryMode(root: PackageJson | undefined): boolean {
  return Object.entries({ ...root?.dependencies, ...root?.devDependencies, ...root?.peerDependencies }).some(
    ([name, spec]) => name.startsWith(FIRST_PARTY_SCOPE) && !spec.startsWith("file:"),
  );
}

/**
 * Every spelling a file could carry an absolute path in: as written, with forward slashes, JSON-escaped (doubled
 * backslashes), URL-encoded and as a file:// URL. Callers compare case-insensitively.
 */
export function pathSpellings(path: string): string[] {
  const forward = path.split("\\").join("/");
  const fileUrl = pathToFileURL(path).href;
  return [...new Set([path, forward, path.split("\\").join("\\\\"), encodeURI(forward), fileUrl, fileUrl.replace(/^file:\/\/\/?/, "")])].filter(
    (p) => p.length > 0,
  );
}

function parsePackage(path: string, text: string, problems: string[]): PackageJson | undefined {
  try {
    return JSON.parse(text) as PackageJson;
  } catch {
    problems.push(`${path}: not valid JSON`);
    return undefined;
  }
}

/** The folder of the nearest package.json at or above a file's folder ("" for the root), if any. */
function owningPackage(file: string, packages: Map<string, PackageJson>): string | undefined {
  let dir = posix.dirname(file);
  for (;;) {
    const key = dir === "." ? "" : dir;
    if (packages.has(key)) return key;
    if (key === "") return undefined;
    dir = posix.dirname(dir);
  }
}

/** Checks an ejected folder given as its files (folder-relative path with forward slashes -> text). Returns the problems. */
export function checkEjectedFiles(files: Record<string, string>, options: SelfCheckOptions = {}): string[] {
  const problems: string[] = [];
  const has = (path: string) => Object.hasOwn(files, path);
  const packages = new Map<string, PackageJson>();
  for (const [path, text] of Object.entries(files)) {
    if (path !== "package.json" && !path.endsWith("/package.json")) continue;
    const pkg = parsePackage(path, text, problems);
    if (pkg) packages.set(path === "package.json" ? "" : path.slice(0, -"/package.json".length), pkg);
  }
  if (!packages.has("")) problems.push("package.json: missing at the root of the folder");
  const registry = (options.mode ?? (registryMode(packages.get("")) ? "registry" : "vendor")) === "registry";
  if (registry) {
    const copied = Object.keys(files).filter((f) => f.startsWith(`${VENDOR_DIR}/`));
    if (copied.length > 0)
      problems.push(`${VENDOR_DIR}/: the first-party packages come from the registry, yet ${copied.length} file(s) are under ${VENDOR_DIR}/`);
  }

  for (const [dir, pkg] of packages) {
    const where = dir ? `${dir}/package.json` : "package.json";
    for (const field of ["dependencies", "devDependencies", "peerDependencies"] as const) {
      for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
        if (spec.startsWith("workspace:")) problems.push(`${where}: ${name} is still "${spec}"`);
        else if (registry && name.startsWith(FIRST_PARTY_SCOPE)) {
          if (!isExactVersion(spec)) problems.push(`${where}: ${name} is "${spec}", not one exact version from the registry`);
        } else if (spec.startsWith("file:")) {
          const target = posix.normalize(posix.join(dir || ".", spec.slice("file:".length)));
          if (escapes(target)) problems.push(`${where}: ${name} points outside the folder (${spec})`);
          else if (!target.startsWith(`${VENDOR_DIR}/`)) problems.push(`${where}: ${name} is not vendored under ${VENDOR_DIR}/ (${spec})`);
          else if (packages.get(target)?.name !== name) problems.push(`${where}: ${name} -> ${spec} is not that package`);
        } else if (name.startsWith(FIRST_PARTY_SCOPE)) problems.push(`${where}: ${name} must come from ${VENDOR_DIR}/ (it is "${spec}")`);
        else if (!isExactVersion(spec)) problems.push(`${where}: ${name} is "${spec}", not one exact version`);
      }
    }
  }

  const forbidden = (options.forbiddenPaths ?? []).filter((p) => p.length > 0).map((p) => p.toLowerCase());
  for (const [file, text] of Object.entries(files)) {
    const lower = text.toLowerCase();
    if (forbidden.some((path) => lower.includes(path))) problems.push(`${file}: names a path of the source repository or of this machine`);
    const vendored = file.startsWith(`${VENDOR_DIR}/`);
    if (!vendored && !file.startsWith(ASSET_DIR) && !MIGRATION_FILE.test(file)) {
      for (const phrase of FORBIDDEN_HEADER_TEXT) if (text.includes(phrase)) problems.push(`${file}: still says "${phrase}"`);
    }
    if (!SOURCE_FILE.test(file) || file.startsWith(ASSET_DIR)) continue;
    if (!vendored && /["']\$(?:import|setting|capability)["']/.test(text)) problems.push(`${file}: has an unresolved assembler option`);
    for (const spec of importSpecifiers(text)) {
      if (isRuntimeModule(spec)) continue;
      if (isRelative(spec)) {
        const resolved = resolveRelative(file, spec, has);
        if (resolved === undefined) problems.push(`${file}: "${spec}" does not resolve`);
        else if (escapes(resolved)) problems.push(`${file}: "${spec}" climbs out of the folder`);
        continue;
      }
      if (posix.isAbsolute(spec) || /^[A-Za-z]:/.test(spec)) {
        problems.push(`${file}: "${spec}" is an absolute path`);
        continue;
      }
      const ownerDir = owningPackage(file, packages);
      const owner = ownerDir === undefined ? undefined : packages.get(ownerDir);
      const { name, subpath } = packageNameOf(spec);
      if (!owner) {
        problems.push(`${file}: no package.json declares "${name}"`);
        continue;
      }
      let targetDir: string | undefined;
      if (owner.name === name) targetDir = ownerDir;
      else {
        // Story 4.26: the tests (test/ and vitest.config.ts at the app's root) run from the devDependencies.
        const testFile = ownerDir === "" && (file === "vitest.config.ts" || file.startsWith("test/"));
        const declared = owner.dependencies?.[name] ?? owner.peerDependencies?.[name] ?? (testFile ? owner.devDependencies?.[name] : undefined);
        if (!declared) {
          problems.push(`${file}: imports "${name}", which ${ownerDir ? `${ownerDir}/package.json` : "package.json"} does not declare`);
          continue;
        }
        if (declared.startsWith("file:")) targetDir = posix.normalize(posix.join(ownerDir || ".", declared.slice("file:".length)));
      }
      if (name.startsWith(FIRST_PARTY_SCOPE) && registry && targetDir !== ownerDir) continue; // installed from the registry
      if (name.startsWith(FIRST_PARTY_SCOPE)) {
        const target = targetDir === undefined ? undefined : packages.get(targetDir);
        if (!target || targetDir === undefined || !targetDir.startsWith(`${VENDOR_DIR}/`)) {
          problems.push(`${file}: "${spec}" does not resolve to ${VENDOR_DIR}/`);
          continue;
        }
        const entry = exportTarget(target, subpath);
        if (!entry || !has(posix.join(targetDir, entry))) problems.push(`${file}: "${spec}" is not exported by ${targetDir}`);
      }
    }
  }
  return [...new Set(problems)].sort();
}

/** Folders of an ejected app that eject never wrote: install and build output, local state, and a git folder. */
export const OUTPUT_DIRS: ReadonlySet<string> = new Set(["node_modules", "dist", ".wrangler", ".git"]);

/** Reads an ejected folder from disk (skipping install and build output) and checks it. */
export function checkEjectedFolder(dir: string, options: SelfCheckOptions = {}): string[] {
  if (!existsSync(dir)) return [`${dir} does not exist`];
  const files: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      if (OUTPUT_DIRS.has(name)) continue;
      if (statSync(join(dir, path)).isDirectory()) walk(path);
      else files[path] = readFileSync(join(dir, path), "utf8");
    }
  };
  walk("");
  return checkEjectedFiles(files, options);
}
