#!/usr/bin/env node
/**
 * scripts/eject-build-check.ts (`pnpm eject:check`, stories 6.5 and 4.3)
 *
 * Proves an ejected app stands on its own, in three runs, each in a new folder outside this repository. Nothing is
 * deployed and nothing is published to the real npm registry.
 *
 * Story 4.3 first packs every package on the publish list and publishes it to a local Verdaccio (registry-check.ts's
 * `publishLocally`: @tangebricks/* served only from what was published there, everything else proxied to npmjs). Then:
 *
 * 1. registry (the default eject) of the reference preset (presets/reference-ai-saas): package-lock.json resolved with
 *    `--registry <local>`'s environment only (no .npmrc, no registry address in any file but package-lock.json's
 *    `resolved` URLs), `npm ci --ignore-scripts`, and every check below; every installed @tangebricks/* package is a real
 *    copy under node_modules (published, built: no TypeScript entry points, nothing from the repository) and the folder
 *    has no vendor/; wrangler bundles each @tangebricks file from node_modules/@tangebricks/<name>/dist/.
 * 2. registry of the stripe-discord-ops preset (webhook-gateway and integration-connections), with its core-auth brick as
 *    the identity (the preset names none, and eject refuses the stub): installed from the local registry, type-checked
 *    and built with wrangler.
 * 2b. (docs: run 3) story 4.16: @tangebricks/cli installed from the local registry into a folder outside the repository ejects a
 *    hand-written two-table blueprint and the reference-ai-saas preset by name; each installs, type-checks and builds
 *    (scripts/lib/eject-outside.ts).
 * 3. `--vendor` of the reference preset, as story 6.5 proved it: installed from public packages only, every installed
 *    @tangebricks/* package the folder's own vendor/ copy, and every check below.
 *
 * Every npm and npx child uses a throwaway cache inside the run's folder, removed at the end.
 *
 * The checks of runs 1 and 3: eject's own self-check on the written folder; `npm run typecheck` passes;
 * `npx wrangler deploy --dry-run --outdir dist` reads nothing outside the folder; the migrations applied to a local D1
 * with `npx wrangler d1 migrations apply --local`, and the built Worker (the folder's own Miniflare) answering GET /readyz
 * 503 before and 200 after them; story 6.6: the landing page (public/) served with the security headers and a path with
 * no file a 404; on a local D1 migrated the way a Tangebricks deploy migrates (every migration plus its sha256 in
 * _projectx_migrations, one of them under an older counter, and a row of data), wrangler first lists every migration as
 * pending and the hand-over check (`adopt-database --check`) fails; the hand-over records them, a second run writes
 * nothing, the check passes, `wrangler d1 migrations list` and `apply` find nothing to apply, the data row is still there
 * and /readyz answers 200. A hand-over over a migration whose recorded sha256 differs is refused, nothing written.
 *
 * Usage:
 *   node scripts/eject-build-check.ts [--out <empty folder outside the repo>] [--keep]
 *
 * Each app folder (under --out too) is deleted once its run has passed, unless --keep; a failed run's folder stays under
 * --out (without --out the temp folder is removed at the end either way).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { catalog } from "../packages/assembler/catalog.generated.ts";
import {
  ADOPT_SCRIPT,
  checkEjectedFolder,
  cleanEnv,
  forbiddenPaths,
  planEject,
  registryEnv,
  runNpm,
  writeEject,
  writeLockfile,
} from "../packages/cli/src/index.ts";
import type { EjectMode } from "../packages/cli/src/index.ts";
import { NPM_CACHE_DIR, npmEnv, publishLocally } from "./registry-check.ts";
import { ejectFromInstalledCli } from "./lib/eject-outside.ts";
import { appImports, installProblems as publishedInstallProblems, metafileProblems as publishedMetafileProblems } from "./lib/registry-tracer.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PRESET = "reference-ai-saas";
/** Story 4.3: a preset with webhook-gateway (and integration-connections), ejectable since story 4.2. */
const WEBHOOK_PRESET = "stripe-discord-ops";

/** Whether `path` is `folder` or inside it. */
export function isInside(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Problems with wrangler's metafile: an input outside the folder, or a first-party source not read from vendor/. */
export function metafileProblems(meta: { inputs?: Record<string, unknown> }, folder: string): string[] {
  const problems: string[] = [];
  for (const input of Object.keys(meta.inputs ?? {})) {
    const abs = resolve(folder, input);
    if (!isInside(abs, folder)) problems.push(`the build read ${input}, outside the ejected folder`);
    else if (/(^|\/)node_modules\/@tangebricks\//.test(input)) problems.push(`the build read ${input}, not a vendor/ source`);
  }
  return problems;
}

/** Every package folder under a node_modules folder, at any depth (scoped ones as `@scope/name`), as absolute paths. */
function installedPackages(modules: string): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  const visit = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".")) continue;
      const full = join(dir, entry);
      if (entry.startsWith("@") && lstatSync(full).isDirectory()) {
        for (const inner of readdirSync(full)) {
          out.push({ name: `${entry}/${inner}`, path: join(full, inner) });
          if (!lstatSync(join(full, inner)).isSymbolicLink()) visit(join(full, inner, "node_modules"));
        }
      } else {
        out.push({ name: entry, path: full });
        if (!lstatSync(full).isSymbolicLink()) visit(join(full, "node_modules"));
      }
    }
  };
  visit(modules);
  return out;
}

/** Problems with what npm installed: a @tangebricks/* package (at any depth) that is not the folder's vendor/ copy, or any package resolving into the repo. */
export function installProblems(folder: string, repo: string): string[] {
  const problems: string[] = [];
  const modules = join(folder, "node_modules");
  if (!existsSync(modules)) return ["npm left no node_modules"];
  const vendor = realpathSync(join(folder, "vendor"));
  const roots = [modules, ...(existsSync(vendor) ? readdirSync(vendor).map((p) => join(vendor, p, "node_modules")) : [])];
  for (const { name, path } of roots.flatMap(installedPackages)) {
    const real = realpathSync(path);
    const shown = relative(folder, path).split("\\").join("/");
    if (isInside(real, repo)) problems.push(`${shown} resolves into the repository (${real})`);
    if (name.startsWith("@tangebricks/") && !isInside(real, vendor)) problems.push(`${shown} is not from vendor/ (${real})`);
  }
  return problems;
}

/**
 * Story 4.3: problems with a registry-mode install. The folder has no vendor/, and every installed @tangebricks/* package
 * is a real copy under node_modules of a published package (built: no TypeScript entry points), none resolving into the
 * repository, each of `required` (the app's direct dependencies) among them.
 */
export function registryInstallProblems(folder: string, repo: string, published: readonly string[], required: readonly string[]): string[] {
  const problems = existsSync(join(folder, "vendor")) ? ["the folder has a vendor/ folder, but its packages come from the registry"] : [];
  return [...problems, ...publishedInstallProblems(folder, repo, published, required)];
}

/** Story 4.3: files that name the registry the lockfile was resolved against (package-lock.json may) or an .npmrc. */
export function registryLeaks(folder: string, registryUrl: string): string[] {
  const problems: string[] = [];
  const host = new URL(registryUrl).host;
  const walk = (rel: string) => {
    for (const name of readdirSync(join(folder, rel))) {
      if (!rel && ["node_modules", "dist", ".wrangler"].includes(name)) continue;
      const path = rel ? `${rel}/${name}` : name;
      if (lstatSync(join(folder, path)).isDirectory()) walk(path);
      else if (name === ".npmrc") problems.push(`${path}: an .npmrc was written`);
      else if (path !== "package-lock.json" && readFileSync(join(folder, path), "utf8").includes(host)) problems.push(`${path}: names the registry ${host}`);
    }
  };
  walk("");
  return problems;
}

/** The Worker's compatibility settings and its D1 database, read from the ejected wrangler.jsonc. */
function wranglerSettings(folder: string): { date: string; flags: string[]; database: string; databaseId: string } {
  const text = readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  const config = JSON.parse(text) as {
    compatibility_date: string;
    compatibility_flags?: string[];
    d1_databases?: Array<{ database_name: string; database_id: string }>;
  };
  const db = config.d1_databases?.[0];
  if (!db) throw new Error("wrangler.jsonc declares no D1 database");
  return { date: config.compatibility_date, flags: config.compatibility_flags ?? [], database: db.database_name, databaseId: db.database_id };
}

const CONTENT_TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

/** Stands in for Cloudflare's ASSETS binding: the folder's public/ files by path ("/" is index.html), 404 for anything else. */
function localAssets(folder: string): (request: Request) => Promise<Response> {
  return async (request) => {
    const path = new URL(request.url).pathname;
    const rel = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
    const file = resolve(folder, "public", rel);
    if (!isInside(file, join(folder, "public")) || !existsSync(file) || !lstatSync(file).isFile()) return new Response("not found", { status: 404 });
    const ext = rel.slice(rel.lastIndexOf("."));
    return new Response(readFileSync(file), { status: 200, headers: { "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream" } });
  };
}

/** Runs the built Worker on the local D1 that wrangler migrated, with the folder's own Miniflare, and reads GET /readyz. */
async function readyz(folder: string): Promise<{ status: number; body: unknown }> {
  const [res] = await fetchWorker(folder, ["/readyz"]);
  return { status: res!.status, body: JSON.parse(res!.text) as unknown };
}

/** Runs the built Worker (the local D1 as wrangler keeps it, public/ as its ASSETS binding) and answers each GET. */
async function fetchWorker(folder: string, paths: string[]): Promise<Array<{ status: number; text: string; headers: Headers }>> {
  const settings = wranglerSettings(folder);
  const require = createRequire(join(folder, "package.json"));
  const { Miniflare, convertV4MiniflareOptions } = (await import(pathToFileURL(require.resolve("miniflare")).href)) as typeof import("miniflare");
  // The same layout wrangler gives Miniflare locally: the database keyed by its id, stored under .wrangler/state/v3.
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      // Relative to the app, not to wherever this script runs (a root path with spaces breaks workerd's startup).
      rootPath: folder,
      modules: true,
      scriptPath: join(folder, "dist", "index.js"),
      compatibilityDate: settings.date,
      compatibilityFlags: settings.flags,
      d1Databases: { DB: settings.databaseId },
      resourcePersistencePath: join(folder, ".wrangler", "state", "v3"),
      serviceBindings: { ASSETS: localAssets(folder) },
    } as never),
  );
  try {
    const out: Array<{ status: number; text: string; headers: Headers }> = [];
    for (const path of paths) {
      const res = await mf.dispatchFetch(`http://localhost${path}`);
      out.push({ status: res.status, text: await res.text(), headers: new Headers([...res.headers.entries()]) });
    }
    return out;
  } finally {
    await mf.dispose();
  }
}

/** Runs the folder's own wrangler (no shell, no Cloudflare credentials) and returns its exit status and output. */
function wrangler(folder: string, args: string[]): { status: number | null; out: string } {
  console.log(`$ wrangler ${args.join(" ")}`);
  const run = spawnSync(process.execPath, [join(folder, "node_modules", "wrangler", "bin", "wrangler.js"), ...args], {
    cwd: folder,
    env: cleanEnv(process.env),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: run.status, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}

/** Runs the folder's hand-over script (`node scripts/adopt-database.mjs ...`) as its README says, locally. */
function adopt(folder: string, args: string[]): { status: number | null; out: string } {
  console.log(`$ node ${ADOPT_SCRIPT} ${args.join(" ")}`);
  const run = spawnSync(process.execPath, [join(folder, ADOPT_SCRIPT), ...args], { cwd: folder, env: cleanEnv(process.env), encoding: "utf8" });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  console.log(out.trim());
  return { status: run.status, out };
}

/** Rows of one query on the local D1. */
function localRows(folder: string, database: string, sql: string): Array<Record<string, unknown>> {
  const res = wrangler(folder, ["d1", "execute", database, "--local", "--json", "--command", sql]);
  if (res.status !== 0) throw new Error(`wrangler d1 execute failed: ${res.out.slice(-1500)}`);
  const parsed = JSON.parse(res.out.slice(res.out.indexOf("["))) as Array<{ results?: Array<Record<string, unknown>> }>;
  return parsed[0]?.results ?? [];
}

/**
 * The SQL of a database as a Tangebricks deploy leaves it: each migration, then its name and sha256 in
 * _projectx_migrations, and one row of data. `renamed` is recorded under an older counter, as when a later brick
 * migration renumbered it (the pipeline and the hand-over match migrations without the counter).
 */
export function tangebricksMigratedSql(migrations: Array<{ name: string; sql: string }>, renamed: string | undefined): string {
  const quote = (t: string) => `'${t.replace(/'/g, "''")}'`;
  const lines = ["CREATE TABLE _projectx_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL);"];
  for (const m of migrations) {
    lines.push(m.sql.trim().endsWith(";") ? m.sql.trim() : `${m.sql.trim()};`);
    const recorded = m.name === renamed ? m.name.replace(/^\d+_/, "0999_") : m.name;
    const sha = createHash("sha256").update(m.sql).digest("hex");
    lines.push(`INSERT INTO _projectx_migrations (name, sha256, applied_at) VALUES (${quote(recorded)}, ${quote(sha)}, '2026-11-01T00:00:00.000Z');`);
  }
  lines.push("CREATE TABLE eject_check_data (note TEXT NOT NULL);", "INSERT INTO eject_check_data (note) VALUES ('written before the hand-over');");
  return `${lines.join("\n")}\n`;
}

/** Story 6.6: the hand-over of a database a Tangebricks deploy migrated, on a local D1, with the folder's own tools. */
function handOverCheck(folder: string): void {
  const { database } = wranglerSettings(folder);
  const dir = join(folder, "migrations");
  const migrations = readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
  const last = migrations.at(-1)!;
  rmSync(join(folder, ".wrangler", "state"), { recursive: true, force: true });
  mkdirSync(join(folder, "dist"), { recursive: true });
  const sqlFile = join(folder, "dist", "tangebricks-migrated.sql");
  writeFileSync(sqlFile, tangebricksMigratedSql(migrations, migrations[0]?.name));
  const seeded = wrangler(folder, ["d1", "execute", database, "--local", "--file", sqlFile]);
  if (seeded.status !== 0) throw new Error(`seeding the Tangebricks-migrated database failed: ${seeded.out.slice(-1500)}`);

  const listedBefore = wrangler(folder, ["d1", "migrations", "list", database, "--local"]);
  if (listedBefore.status !== 0 || listedBefore.out.includes("No migrations to apply") || !listedBefore.out.includes(last.name))
    throw new Error(`before the hand-over wrangler should list every migration as pending:\n${listedBefore.out.slice(-1500)}`);
  const due = adopt(folder, ["--local", "--check"]);
  if (due.status !== 1 || !due.out.includes("hand-over is due")) throw new Error(`the hand-over check passed before the hand-over (exit ${due.status})`);
  const dry = adopt(folder, ["--local", "--dry-run"]);
  // (`wrangler d1 migrations list` above created wrangler's table, empty.)
  if (dry.status !== 0 || Number(localRows(folder, database, "SELECT COUNT(*) AS n FROM d1_migrations")[0]?.n) !== 0)
    throw new Error("the dry run wrote something, or failed");
  const first = adopt(folder, ["--local"]);
  if (first.status !== 0 || !first.out.includes(`handed over ${migrations.length} migration(s)`))
    throw new Error(`the hand-over failed (exit ${first.status})`);
  const second = adopt(folder, ["--local"]);
  if (second.status !== 0 || !second.out.includes("nothing to write")) throw new Error(`a second hand-over was not a no-op (exit ${second.status})`);
  const check = adopt(folder, ["--local", "--check"]);
  if (check.status !== 0) throw new Error(`the hand-over check failed after the hand-over (exit ${check.status})`);

  const listedAfter = wrangler(folder, ["d1", "migrations", "list", database, "--local"]);
  if (listedAfter.status !== 0 || !listedAfter.out.includes("No migrations to apply"))
    throw new Error(`after the hand-over wrangler still lists migrations to apply:\n${listedAfter.out.slice(-1500)}`);
  const applied = wrangler(folder, ["d1", "migrations", "apply", database, "--local"]);
  if (applied.status !== 0 || !applied.out.includes("No migrations to apply"))
    throw new Error(`after the hand-over wrangler applied migrations again:\n${applied.out.slice(-1500)}`);
  const recorded = localRows(folder, database, "SELECT name FROM d1_migrations ORDER BY id").map((r) => String(r.name));
  if (recorded.join(",") !== migrations.map((m) => m.name).join(","))
    throw new Error(`d1_migrations does not list exactly the migration files: ${recorded.join(", ")}`);
  const kept = localRows(folder, database, "SELECT note FROM eject_check_data");
  if (kept.length !== 1) throw new Error(`the data row written before the hand-over is gone (${kept.length} rows)`);
  console.log(`hand-over: ${migrations.length} migrations recorded for wrangler, nothing pending, nothing applied twice, the data row kept`);

  // A migration whose SQL is not what ran is refused, with nothing written.
  const where = `WHERE name = '${last.name.replace(/'/g, "''")}'`;
  localRows(folder, database, "DELETE FROM d1_migrations");
  localRows(folder, database, `UPDATE _projectx_migrations SET sha256 = '${"0".repeat(64)}' ${where}`);
  const refused = adopt(folder, ["--local"]);
  if (refused.status !== 1 || !refused.out.includes("refused") || localRows(folder, database, "SELECT name FROM d1_migrations").length !== 0)
    throw new Error(`a hand-over over a changed migration was not refused with nothing written (exit ${refused.status})`);
  // The record put back and handed over again, so /readyz reads the database as the README leaves it.
  localRows(folder, database, `UPDATE _projectx_migrations SET sha256 = '${createHash("sha256").update(last.sql).digest("hex")}' ${where}`);
  if (adopt(folder, ["--local"]).status !== 0) throw new Error("the hand-over failed after the record was put back");
}

function run(command: "npm" | "npx", args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  console.log(`$ ${command} ${args.join(" ")}`);
  const { status, error } = runNpm(command, args, cwd, "inherit", env);
  if (error || status !== 0) throw new Error(`${command} ${args.join(" ")} ${error ? `could not run (${error.message})` : `exited ${status}`}`);
}

function fail(problems: string[], what: string): void {
  if (problems.length === 0) return;
  throw new Error(`${what}:\n  ${problems.join("\n  ")}`);
}

/** Ejects a preset into `folder` (registry mode, or --vendor) and writes its package-lock.json; returns the plan. */
function ejectPreset(preset: string, folder: string, mode: EjectMode, env: NodeJS.ProcessEnv, overrides: Record<string, unknown> = {}) {
  const blueprint = { ...(JSON.parse(readFileSync(join(repoRoot, "presets", `${preset}.blueprint.json`), "utf8")) as Record<string, unknown>), ...overrides };
  const plan = planEject({ blueprint, catalog, repoRoot, date: new Date().toISOString().slice(0, 10), mode });
  if (!plan.ok) throw new Error(`eject of ${preset} (${mode}) refused:\n  ${plan.errors.join("\n  ")}`);
  fail(writeEject(folder, plan.files, { repoRoot }), "eject's self-check");
  const packages = mode === "vendor" ? `vendored ${plan.vendored.join(", ")}` : `from the registry: ${Object.keys(plan.registry).join(", ")}`;
  console.log(`ejected ${plan.project} (${mode}) to ${folder}; ${packages}`);
  const lockProblem = writeLockfile(folder, "inherit", env);
  if (lockProblem) throw new Error(lockProblem);
  return plan;
}

/** Installs the folder as its deploy workflow does, with no install scripts (wrangler, workerd and esbuild must work without them). */
function install(folder: string, env: NodeJS.ProcessEnv): void {
  console.log("$ npm ci --ignore-scripts --no-audit --no-fund");
  const { status, error } = runNpm("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], folder, "inherit", env);
  if (error || status !== 0) throw new Error(`npm ci ${error ? `could not run (${error.message})` : `exited ${status}`}`);
}

/** Type-checks and builds the folder with its own tools; returns wrangler's metafile. */
function typecheckAndBuild(folder: string, env: NodeJS.ProcessEnv): { inputs?: Record<string, unknown> } {
  run("npm", ["run", "typecheck"], folder, env);
  run("npx", ["--no-install", "wrangler", "deploy", "--dry-run", "--outdir", "dist", "--metafile", "dist/meta.json"], folder, env);
  if (!existsSync(join(folder, "dist", "index.js"))) throw new Error("wrangler wrote no dist/index.js");
  return JSON.parse(readFileSync(join(folder, "dist", "meta.json"), "utf8")) as { inputs?: Record<string, unknown> };
}

/** /readyz before and after wrangler's migrations, the landing page, and the hand-over of a Tangebricks-migrated database. */
async function runChecks(folder: string, env: NodeJS.ProcessEnv): Promise<void> {
  const before = await readyz(folder);
  if (before.status !== 503) throw new Error(`/readyz before any migration answered ${before.status}, not 503: ${JSON.stringify(before.body)}`);
  run("npx", ["--no-install", "wrangler", "d1", "migrations", "apply", wranglerSettings(folder).database, "--local"], folder, env);
  const after = await readyz(folder);
  const checks = (after.body as { ok?: boolean; checks?: Record<string, string> }) ?? {};
  if (after.status !== 200 || checks.ok !== true)
    throw new Error(`/readyz after wrangler's migrations answered ${after.status}: ${JSON.stringify(after.body)}`);
  console.log(`/readyz: 503 before the migrations, 200 after them (${JSON.stringify(checks.checks)})`);

  // Story 6.6: the landing page is served by the ejected Worker itself, with the security headers.
  const [landing, missing] = await fetchWorker(folder, ["/", "/no-such-file.txt"]);
  const csp = landing!.headers.get("content-security-policy") ?? "";
  if (
    landing!.status !== 200 ||
    !/<html/i.test(landing!.text) ||
    !csp.includes("frame-ancestors 'none'") ||
    landing!.headers.get("x-content-type-options") !== "nosniff"
  )
    throw new Error(`GET / answered ${landing!.status} (${csp || "no CSP"}): the landing page is not served with its security headers`);
  if (missing!.status !== 404) throw new Error(`GET of a path with no file answered ${missing!.status}, not 404`);
  console.log("landing page: GET / answers 200 with the security headers; a path with no file is a 404");

  // Story 6.6: the hand-over of a database a Tangebricks deploy migrated, then /readyz on it.
  handOverCheck(folder);
  const adopted = await readyz(folder);
  if (adopted.status !== 200) throw new Error(`/readyz after the hand-over answered ${adopted.status}: ${JSON.stringify(adopted.body)}`);
  console.log("/readyz after the hand-over: 200");
}

const bundleSize = (folder: string) => {
  const code = readFileSync(join(folder, "dist", "index.js"));
  return `dist/index.js ${(code.length / 1024).toFixed(1)} KiB (gzip ${(gzipSync(code).length / 1024).toFixed(1)} KiB)`;
};

export async function main(argv: string[]): Promise<number> {
  const keep = argv.includes("--keep");
  const outArg = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : undefined;
  const root = resolve(outArg ?? mkdtempSync(join(tmpdir(), "px-eject-")));
  const registryApp = join(root, PRESET);
  const vendorApp = join(root, `${PRESET}-vendor`);
  const webhookApp = join(root, WEBHOOK_PRESET);
  const passed: string[] = [];
  // A run's folder (an installed app, a few hundred MB) is removed once it has passed, unless --keep: less disk at once.
  const done = (folder: string) => {
    if (!keep) rmSync(folder, { recursive: true, force: true });
  };
  try {
    if (isInside(root, repoRoot) || isInside(repoRoot, root)) throw new Error(`${root} must be outside the repository (${repoRoot})`);
    if (existsSync(root) && readdirSync(root).length > 0) throw new Error(`${root} is not empty`);
    mkdirSync(root, { recursive: true });

    // Story 4.3: the publish list, packed and published to a local registry, for the two registry-mode runs.
    const { registry, packages } = await publishLocally(join(root, "registry-work"), repoRoot);
    const published = packages.map((p) => p.name);
    try {
      // Every npm and npx child uses a throwaway cache under the run's folder, removed at the end.
      const env = npmEnv(root, registryEnv(registry.url));

      // 1. The reference app, registry mode (the default eject).
      const plan = ejectPreset(PRESET, registryApp, "registry", env);
      fail(registryLeaks(registryApp, registry.url), "the registry address is only for resolving");
      install(registryApp, env);
      const direct = Object.keys(plan.registry);
      fail(registryInstallProblems(registryApp, repoRoot, published, direct), "the install (registry)");
      const meta = typecheckAndBuild(registryApp, env);
      // Story 4.5: the app also pins first-party peers it never imports; only what its code imports must be in the build.
      const imported = new Set(appImports(registryApp));
      fail(
        publishedMetafileProblems(
          meta,
          registryApp,
          repoRoot,
          direct.filter((d) => imported.has(d)),
        ),
        "the build (registry)",
      );
      fail(checkEjectedFolder(registryApp, { forbiddenPaths: forbiddenPaths(repoRoot), mode: "registry" }), "the folder after install and build");
      await runChecks(registryApp, env);
      passed.push(
        `${PRESET} (registry): ${direct.length} @tangebricks packages from the registry, every one built dist/ from node_modules, no vendor/; type-checked, built, ready on a local D1 migrated by wrangler, serves its landing page, hand-over passes; ${bundleSize(registryApp)}`,
      );
      done(registryApp);

      // 2. stripe-discord-ops (webhook-gateway, integration-connections), registry mode: install, type-check, build.
      // The preset names no identity, so it would assemble with the header-trusting stub, which eject refuses (and whose
      // scaffolding does not type-check strictly); its core-auth brick is made the identity, as an ejected app needs.
      const hooks = ejectPreset(WEBHOOK_PRESET, webhookApp, "registry", env, { identity: "core-auth" });
      install(webhookApp, env);
      const hookDirect = Object.keys(hooks.registry);
      fail(registryInstallProblems(webhookApp, repoRoot, published, hookDirect), "the install (stripe-discord-ops)");
      const hookImported = new Set(appImports(webhookApp));
      fail(
        publishedMetafileProblems(
          typecheckAndBuild(webhookApp, env),
          webhookApp,
          repoRoot,
          hookDirect.filter((d) => hookImported.has(d)),
        ),
        "the build (stripe-discord-ops)",
      );
      passed.push(`${WEBHOOK_PRESET} (registry): ${hookDirect.join(", ")} installed from the registry, type-checked and built; ${bundleSize(webhookApp)}`);
      done(webhookApp);

      // 2b. Story 4.16: the CLI installed from the registry, outside the repository, ejects a blueprint and a preset.
      passed.push(
        ...ejectFromInstalledCli(join(root, "outside"), env, new Map(packages.map((p) => [p.name, p.version])), (folder) => [
          ...registryLeaks(folder, registry.url),
          ...checkEjectedFolder(folder, { forbiddenPaths: forbiddenPaths(repoRoot), mode: "registry" }),
        ]),
      );
      done(join(root, "outside"));
    } finally {
      await registry.stop();
    }
    done(join(root, "registry-work"));

    // 3. The reference app with --vendor, as story 6.5 proved it: public packages only, @tangebricks/* from vendor/.
    const publicEnv = npmEnv(root, cleanEnv(process.env));
    const vendored = ejectPreset(PRESET, vendorApp, "vendor", publicEnv);
    install(vendorApp, publicEnv);
    fail(installProblems(vendorApp, repoRoot), "the install (--vendor)");
    fail(metafileProblems(typecheckAndBuild(vendorApp, publicEnv), vendorApp), "the build (--vendor)");
    fail(checkEjectedFolder(vendorApp, { forbiddenPaths: forbiddenPaths(repoRoot), mode: "vendor" }), "the folder after install and build");
    await runChecks(vendorApp, publicEnv);
    passed.push(
      `${PRESET} (--vendor): ${vendored.vendored.length} packages from vendor/, public packages only; type-checked, built, ready on a local D1 migrated by wrangler, serves its landing page, hand-over passes; ${bundleSize(vendorApp)}`,
    );

    console.log(`eject check passed (npm ci --ignore-scripts, outside the repository, nothing deployed):\n  ${passed.join("\n  ")}`);
    return 0;
  } catch (error) {
    console.error(`eject check failed: ${(error as Error).message}`);
    return 1;
  } finally {
    // npm's throwaway caches go even with --keep (or --out): the run's own, and the local publish's.
    for (const cache of [join(root, NPM_CACHE_DIR), join(root, "registry-work", NPM_CACHE_DIR)]) rmSync(cache, { recursive: true, force: true });
    if (keep) console.log(`kept ${root}`);
    else if (!outArg) rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
