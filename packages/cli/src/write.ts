// Writing an ejected folder, safely. The marker file records every file eject wrote with its sha256, so `--force` can
// replace an earlier eject without touching anything its owner added or changed. A lockfile (package-lock.json) is then
// generated with npm, so every later install resolves the same packages.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { EJECT_MARKER, forbiddenPaths } from "./eject.ts";
import { OUTPUT_DIRS, checkEjectedFolder } from "./self-check.ts";

export interface WriteOptions {
  /** Replace an earlier eject: only files it wrote that are still unchanged are removed, and nothing else may be there. */
  force?: boolean;
  /** The repository root: never written to, inside or above. */
  repoRoot?: string;
}

/** What the marker file holds once a folder is written. */
interface Marker {
  ejectedFrom: string;
  files: Record<string, string>;
  [key: string]: unknown;
}

const LOCKFILE = "package-lock.json";
const SHA256 = /^[0-9a-f]{64}$/;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** Why a folder-relative path cannot be written or removed, or undefined when it is a plain path inside the folder. */
export function unsafePath(path: string): string | undefined {
  if (typeof path !== "string" || path.length === 0) return "an empty path";
  if (path.includes("\\")) return `"${path}" has a backslash`;
  if (path.startsWith("/") || isAbsolute(path) || /^[A-Za-z]:/.test(path)) return `"${path}" is absolute`;
  if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return `"${path}" has an empty, "." or ".." segment`;
  return undefined;
}

/** Whether `path` is `folder` or inside it. */
function isInside(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Reads and checks an earlier eject's marker; a string is why it cannot be trusted. */
function readMarker(out: string): Marker | string {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(join(out, EJECT_MARKER), "utf8"));
  } catch {
    return `${EJECT_MARKER} is not valid JSON`;
  }
  const marker = data as Partial<Marker> | null;
  if (!marker || typeof marker !== "object" || marker.ejectedFrom !== "Tangebricks") return `${EJECT_MARKER} is not an eject marker`;
  if (!marker.files || typeof marker.files !== "object" || Array.isArray(marker.files)) return `${EJECT_MARKER} lists no written files`;
  for (const [path, hash] of Object.entries(marker.files)) {
    const unsafe = unsafePath(path);
    if (unsafe) return `${EJECT_MARKER} lists ${unsafe}`;
    if (typeof hash !== "string" || !SHA256.test(hash)) return `${EJECT_MARKER} has no sha256 for "${path}"`;
  }
  return marker as Marker;
}

/** Every file of a folder (forward slashes), skipping install and build output and the git folder at the top. */
function listFiles(out: string): string[] {
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(out, rel)).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      if (!rel && OUTPUT_DIRS.has(name)) continue;
      if (statSync(join(out, path)).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk("");
  return files;
}

/** Removes what an earlier eject wrote, after checking that nothing else is there and nothing it wrote was changed. */
function clearEarlierEject(out: string): string[] {
  if (existsSync(join(out, ".git"))) return [`${out} has a .git folder; --force never replaces a repository (move the app or eject elsewhere)`];
  if (!existsSync(join(out, EJECT_MARKER)))
    return [`${out} is not empty and was not written by eject (no ${EJECT_MARKER}); --force only replaces an earlier eject`];
  const marker = readMarker(out);
  if (typeof marker === "string") return [`${out}: ${marker}; --force will not remove anything`];
  const unknown: string[] = [];
  const modified: string[] = [];
  const present = listFiles(out).filter((p) => p !== EJECT_MARKER);
  for (const path of present) {
    const recorded = marker.files[path];
    if (recorded === undefined) unknown.push(path);
    else if (sha256(readFileSync(join(out, path))) !== recorded) modified.push(path);
  }
  if (unknown.length > 0 || modified.length > 0) {
    return [
      `${out} has files eject did not write, or changed since; --force removes nothing. Move them away first:`,
      ...unknown.map((p) => `  not written by eject: ${p}`),
      ...modified.map((p) => `  changed since the eject: ${p}`),
    ];
  }
  for (const path of present) {
    const target = resolve(out, path);
    if (!isInside(target, out) || target === out) return [`${path} is outside ${out}`];
  }
  for (const path of present) rmSync(resolve(out, path));
  rmSync(join(out, EJECT_MARKER));
  // Folders the removed files left empty (deepest first); output folders are left as they are.
  const dirs = new Set<string>();
  for (const path of present) for (let d = dirname(path); d !== "."; d = dirname(d)) dirs.add(d);
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    const abs = resolve(out, dir);
    if (existsSync(abs) && readdirSync(abs).length === 0) rmdirSync(abs);
  }
  return [];
}

/** Adds files to the marker's record (path -> sha256 of what is on disk now). */
function recordInMarker(out: string, paths: string[]): void {
  const marker = readMarker(out);
  if (typeof marker === "string") throw new Error(marker);
  for (const path of paths) marker.files[path] = sha256(readFileSync(join(out, path)));
  marker.files = Object.fromEntries(Object.entries(marker.files).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(join(out, EJECT_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
}

/** Writes a planned eject to `outDir`, then runs the self-check on what is on disk. Returns the problems ([] when written and clean). */
export function writeEject(outDir: string, files: Record<string, string>, options: WriteOptions = {}): string[] {
  const out = resolve(outDir);
  if (options.repoRoot) {
    const root = resolve(options.repoRoot);
    if (isInside(out, root)) return [`${out} is inside the repository; eject to a folder outside it`];
    if (isInside(root, out)) return [`${out} is the repository or a folder above it; choose another --out`];
  }
  const unsafe = Object.keys(files).flatMap((p) => {
    const why = unsafePath(p);
    return why ? [`refusing to write ${why}`] : [];
  });
  if (unsafe.length > 0) return unsafe;
  if (!files[EJECT_MARKER]) return [`the plan has no ${EJECT_MARKER}`];
  if (existsSync(out)) {
    if (!statSync(out).isDirectory()) return [`${out} is a file, not a folder`];
    if (readdirSync(out).length > 0) {
      if (!options.force) return [`${out} is not empty; pass --force to replace an app ejected there earlier`];
      const problems = clearEarlierEject(out);
      if (problems.length > 0) return problems;
    }
  }
  const written: Record<string, string> = {};
  for (const [path, text] of Object.entries(files)) {
    const target = resolve(out, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    if (path !== EJECT_MARKER) written[path] = sha256(Buffer.from(text, "utf8"));
  }
  const marker = JSON.parse(files[EJECT_MARKER]) as Record<string, unknown>;
  writeFileSync(join(out, EJECT_MARKER), `${JSON.stringify({ ...marker, files: written }, null, 2)}\n`);
  return checkEjectedFolder(out, options.repoRoot ? { forbiddenPaths: forbiddenPaths(options.repoRoot) } : {});
}

/** The environment for npm and wrangler: nothing inherited from a pnpm or npm script runner, no Cloudflare credentials, no telemetry. */
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    const k = key.toLowerCase();
    if (k.startsWith("npm_") || k.startsWith("pnpm") || k.startsWith("cloudflare_") || k === "init_cwd") continue;
    out[key] = value;
  }
  out.WRANGLER_SEND_METRICS = "false";
  out.CI = env.CI ?? "1";
  return out;
}

/** Runs npm (or npx) in a folder with a clean environment. Returns the exit status, or the spawn error. */
export function runNpm(
  command: "npm" | "npx" | "node",
  args: string[],
  cwd: string,
  stdio: "inherit" | "pipe" = "inherit",
  env: NodeJS.ProcessEnv = cleanEnv(process.env),
): { status: number | null; error?: Error; output?: string } {
  // On Windows npm and npx are .cmd files, which only a shell runs; callers pass fixed words with no spaces or quotes.
  // A piped run keeps up to 64 MiB of output (Node's 1 MiB default would kill a chatty one, such as a test run).
  const maxBuffer = 64 * 1024 * 1024;
  const result =
    process.platform === "win32"
      ? spawnSync([command, ...args].join(" "), { cwd, env, stdio, shell: true, maxBuffer })
      : spawnSync(command, args, { cwd, env, stdio, maxBuffer });
  const output = stdio === "pipe" ? `${result.stdout?.toString() ?? ""}${result.stderr?.toString() ?? ""}` : undefined;
  return { status: result.status, ...(result.error ? { error: result.error } : {}), ...(output !== undefined ? { output } : {}) };
}

/**
 * Story 4.3: the environment npm resolves an ejected folder's packages in (registry mode). The registry is the one in
 * effect (`npm_config_registry`, which cleanEnv would otherwise drop, or npm's own configuration), or `registry` when
 * given; npm's cache is the one in effect too (`npm_config_cache`). Both reach npm in the environment only, never
 * written into the folder.
 */
export function registryEnv(registry?: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = cleanEnv(env);
  const inEffect = registry ?? env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY;
  if (inEffect) out.npm_config_registry = inEffect;
  const cache = env.npm_config_cache ?? env.NPM_CONFIG_CACHE;
  if (cache) out.npm_config_cache = cache;
  return out;
}

/** npm's lines saying a package or version is not on the registry (E404, ETARGET), if its output has any. */
export function notOnRegistry(output: string): string[] {
  return [
    ...new Set(
      output
        .split(/\r?\n/)
        .map((line) => line.replace(/^npm (?:ERR!|error)\s*/, "").trim())
        .filter((line) => /\b(?:E404|ETARGET)\b|is not in this registry|No matching version found|404 Not Found/i.test(line)),
    ),
  ];
}

export interface LockfileResult {
  /** Why no lockfile was written; undefined when it was. */
  problem?: string;
  /** Set when npm said @tangebricks/* packages are not on the registry: the ones it named (never empty). */
  missing?: string[];
}

/**
 * Writes package-lock.json for an ejected folder (`npm install --package-lock-only --ignore-scripts`: resolves and locks,
 * installs nothing, runs nothing) and records it in the marker. Returns a problem, or undefined when written.
 */
export function writeLockfile(out: string, stdio: "inherit" | "pipe" = "pipe", env?: NodeJS.ProcessEnv): string | undefined {
  return lockFolder(out, stdio, env).problem;
}

/** writeLockfile, saying also whether npm failed because packages are not on the registry (story 4.3). */
export function lockFolder(out: string, stdio: "inherit" | "pipe" = "pipe", env?: NodeJS.ProcessEnv): LockfileResult {
  const result = runNpm("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], out, stdio, env);
  if (result.error) return { problem: `npm could not be run (${result.error.message}); run \`npm install\` in ${out} to create ${LOCKFILE}` };
  if (result.status !== 0 || !existsSync(join(out, LOCKFILE))) {
    // Only a missing @tangebricks/* package is reported as such: --vendor cannot help with a missing third-party one.
    const lines = notOnRegistry(result.output ?? "");
    const missing = [
      ...new Set(lines.flatMap((l) => [...l.matchAll(/@tangebricks(?:\/|%2f)([a-z0-9][a-z0-9._-]*)/gi)].map((m) => `@tangebricks/${m[1]}`))),
    ].sort();
    if (missing.length > 0) {
      return {
        problem: `packages this app depends on are not on the registry (${env?.npm_config_registry ?? "npm's configured registry"}): ${missing.join(", ")}\n  npm: ${lines.slice(0, 3).join("\n  npm: ")}`,
        missing,
      };
    }
    return { problem: `npm install --package-lock-only exited ${result.status}; run \`npm install\` in ${out} to create ${LOCKFILE}` };
  }
  recordInMarker(out, [LOCKFILE]);
  return {};
}
