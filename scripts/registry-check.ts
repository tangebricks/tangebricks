#!/usr/bin/env node
/**
 * scripts/registry-check.ts (`pnpm registry:check`, stories 4.1 and 4.2)
 *
 * Proves that the built packages install, type-check and build from a registry outside the repository. It packs every
 * package on the publish list (scripts/lib/publish-list.ts: the production- and beta-tier bricks, sdk, telemetry, cli,
 * mcp-server and the @tangebricks packages they need at run time) with pnpm (each package's prepack builds dist/, and
 * publishConfig points the tarball's exports and bin there), checks each tarball (every export subpath and bin built
 * under dist/, no test files, fixtures, source maps, environment files or credential-shaped strings, the publish
 * metadata, still `private: true`), stages a copy with `private: false` (the only change; the repository's own copy
 * stays private), starts a local Verdaccio in a temp folder (`@tangebricks/*` served only from what is published to it,
 * every other package proxied to npmjs), publishes them in dependency order, and in new folders outside the repository
 * (third-party versions pinned from pnpm-lock.yaml, `.npmrc` pointing at the local registry, `npm install` with no
 * install scripts; any package resolving into the repository, a @tangebricks/* package that is not an installed copy of
 * a staged one, or an installed manifest on TypeScript source fails):
 *
 * - the 4.1 tracer app (sdk, telemetry and credit-wallet behind a bearer secret): `tsc --noEmit` (strict, the installed
 *   .d.ts files checked too), `wrangler deploy --dry-run` (every @tangebricks file wrangler bundles must be
 *   node_modules/@tangebricks/<name>/dist/*), the shipped credit-wallet migrations applied to a local D1 with wrangler,
 *   and the built Worker run in the app's own Miniflare: 401 without the secret, 200 with a zero balance with it;
 * - an app importing every export subpath of every published package: strict `tsc`, and `npx tangebricks --help` from the
 *   installed command line exits 0;
 * - the app the assembler makes from every production-tier brick: strict `tsc` and `wrangler deploy --dry-run`, every
 *   brick bundled from its dist/;
 * - an app that uses one part of a brick (story 15.8, scripts/lib/registry-parts.ts): strict `tsc`, and one
 *   `wrangler deploy --dry-run` per part, with no route module in it.
 *
 * With --live (owner's test account, credentials from the environment only) the tracer app is then deployed to a
 * workers.dev preview, checked (401 without the secret, 200 and a zero balance with it) and torn down: see
 * scripts/lib/registry-live.ts. The evidence goes to evidence/deployed/registry-tracer-result.json, redacted.
 *
 * Usage:
 *   pnpm registry:check [--keep]
 *   node --env-file=<outside the repo>/.env scripts/registry-check.ts --live --state-dir <outside the repo>/registry-4.1
 *   node --env-file=<outside the repo>/.env scripts/registry-check.ts --teardown --state-dir <same folder>
 *
 * Nothing is ever published to the real npm registry: every publish names the local registry, refused unless it is
 * http://127.0.0.1:<port>/.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { WORKERS_TYPES_VERSION, WRANGLER_VERSION, cleanEnv, runNpm } from "../packages/cli/src/index.ts";
import { CredentialsError, fileStore, findSecrets, loadCredentials } from "../packages/deploy/src/provisioner/index.ts";
import { stampEvidence, writeEvidence } from "./lib/evidence-stamp.ts";
import { recordLiveIntegrity } from "./lib/live-evidence.ts";
import { accountSubdomainOf, redactWorkersDevSubdomains } from "./lib/redact-subdomain.ts";
import type { RegistryLiveResult, ToolRun } from "./lib/registry-live.ts";
import { assemble } from "../packages/assembler/src/index.ts";
import { catalog } from "../packages/assembler/catalog.generated.ts";
import { publishList, readBrickTiers } from "./lib/publish-list.ts";
import type { PublishedPackage } from "./lib/publish-list.ts";
import {
  ALL_EXPORTS_PINS,
  TRACER_DATABASE,
  TRACER_LOCAL_DATABASE_ID,
  TRACER_PACKAGE_NAMES,
  TRACER_SECRET_NAME,
  allExportsAppFiles,
  assertLocalRegistry,
  firstPartyNeeds,
  installProblems,
  isInside,
  lockPins,
  metafileProblems,
  productionAppFiles,
  productionBlueprint,
  productionBricks,
  publishedExports,
  shippedMigrations,
  readTarball,
  stagedManifest,
  tarballProblems,
  tracerAppFiles,
  verdaccioConfig,
} from "./lib/registry-tracer.ts";
import type { PackedManifest, TracerPackage } from "./lib/registry-tracer.ts";
import { PARTS_BUILDS, PARTS_PACKAGES, partsAppFiles, partsBuildProblems, wholeBrickImports } from "./lib/registry-parts.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const RESULT_FILE = "registry-tracer-result.json";

function fail(problems: string[], what: string): void {
  if (problems.length === 0) return;
  throw new Error(`${what}:\n  ${problems.join("\n  ")}`);
}

/** The environment for pnpm pack: this process's, without a parent pnpm run's package or lifecycle context or any Cloudflare credential. */
function packEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(npm_package_|npm_lifecycle_|npm_config_workspace|PNPM_SCRIPT_SRC_DIR|CLOUDFLARE_)/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

/** Packs one package with pnpm (its prepack builds dist/) into `dest`; returns the tarball's path. */
function pnpmPack(dir: string, dest: string): string {
  const before = new Set(existsSync(dest) ? readdirSync(dest) : []);
  const args = ["pack", "--pack-destination", dest];
  const execpath = process.env.npm_execpath;
  console.log(`$ pnpm ${args.join(" ")}   (in ${dir})`);
  const run =
    execpath && /pnpm\.c?js$/i.test(execpath)
      ? spawnSync(process.execPath, [execpath, ...args], { cwd: dir, env: packEnv(), encoding: "utf8" })
      : spawnSync(process.platform === "win32" ? `pnpm pack --pack-destination "${dest}"` : "pnpm", process.platform === "win32" ? [] : args, {
          cwd: dir,
          env: packEnv(),
          encoding: "utf8",
          shell: process.platform === "win32",
        });
  if (run.status !== 0) throw new Error(`pnpm pack failed in ${dir} (exit ${run.status}):\n${`${run.stdout ?? ""}${run.stderr ?? ""}`.slice(-2000)}`);
  const made = readdirSync(dest).filter((f) => f.endsWith(".tgz") && !before.has(f));
  if (made.length !== 1) throw new Error(`pnpm pack in ${dir} made ${made.length} tarballs`);
  return join(dest, made[0]!);
}

/** A free port on 127.0.0.1. */
async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

export interface LocalRegistry {
  url: string;
  token: string;
  stop(): Promise<void>;
  output(): string;
}

/** Starts Verdaccio (the repository's pinned dev dependency) on a free loopback port with its storage under `dir`. */
export async function startRegistry(dir: string): Promise<LocalRegistry> {
  const require = createRequire(import.meta.url);
  // verdaccio's exports do not list package.json: its root is found above its main entry.
  let root = dirname(require.resolve("verdaccio"));
  while (!existsSync(join(root, "package.json")) || JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name !== "verdaccio") {
    if (dirname(root) === root) throw new Error("cannot find the verdaccio package");
    root = dirname(root);
  }
  const bin = join(root, "bin", "verdaccio");
  const config = join(dir, "verdaccio.yaml");
  mkdirSync(join(dir, "storage"), { recursive: true });
  writeFileSync(config, JSON.stringify(verdaccioConfig({ storage: join(dir, "storage"), htpasswd: join(dir, "htpasswd") }), null, 2));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  assertLocalRegistry(url);
  let output = "";
  const child = spawn(process.execPath, [bin, "--config", config, "--listen", `127.0.0.1:${port}`], {
    cwd: dir,
    env: cleanEnv(process.env),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
  child.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const stop = async () => {
    if (child.exitCode === null) child.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  };
  let up = false;
  for (const started = Date.now(); Date.now() - started < 60_000 && child.exitCode === null; await new Promise((r) => setTimeout(r, 250))) {
    up = await fetch(`${url}-/ping`)
      .then((r) => r.ok)
      .catch(() => false);
    if (up) break;
  }
  if (!up) {
    await stop();
    throw new Error(`Verdaccio did not start:\n${output.slice(-2000)}`);
  }
  // The run's one user: publishing needs it. Its password lives only in this process.
  const user = "registry-tracer";
  const res = await fetch(`${url}-/user/org.couchdb.user:${user}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: user, password: randomBytes(24).toString("hex") }),
  });
  const body = (await res.json().catch(() => ({}))) as { token?: string };
  if (!res.ok || !body.token) {
    await stop();
    throw new Error(`creating the local registry's user failed (${res.status})`);
  }
  console.log(`local registry (Verdaccio) on ${url}`);
  return { url, token: body.token, stop, output: () => output };
}

export function npmrcFor(registry: LocalRegistry): string {
  const host = registry.url.replace(/^http:/, "");
  return `registry=${registry.url}\n@tangebricks:registry=${registry.url}\n${host}:_authToken=${registry.token}\n`;
}

/** The folder, under a run's work dir, that holds npm's cache for that run: thrown away with the work dir. */
export const NPM_CACHE_DIR = "npm-cache";

/**
 * The environment every npm and npx child of a check runs in: `base` (cleanEnv's allowlist by default) with npm's cache
 * in a throwaway folder under the run's work dir, so repeated checks never grow the user's own npm cache.
 */
export function npmEnv(work: string, base: NodeJS.ProcessEnv = cleanEnv(process.env)): NodeJS.ProcessEnv {
  return { ...base, npm_config_cache: join(work, NPM_CACHE_DIR) };
}

function run(command: "npm" | "npx", args: string[], cwd: string, work: string): void {
  console.log(`$ ${command} ${args.join(" ")}`);
  const { status, error } = runNpm(command, args, cwd, "inherit", npmEnv(work));
  if (error || status !== 0) throw new Error(`${command} ${args.join(" ")} ${error ? `could not run (${error.message})` : `exited ${status}`}`);
}

/** Runs the app's own wrangler (no shell) with `env`, asynchronously (the live drill's proxy lives in this process). */
function appWrangler(folder: string, args: string[], env: NodeJS.ProcessEnv): Promise<ToolRun> {
  console.log(`$ wrangler ${args.join(" ")}`);
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(folder, "node_modules", "wrangler", "bin", "wrangler.js"), ...args], {
      cwd: folder,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.on("error", (error) => done({ status: null, out: `${out}\n${error.message}` }));
    child.on("close", (status) => done({ status, out }));
  });
}

/** Runs the built Worker on the local D1 wrangler migrated, in the app's own Miniflare, and answers each request. */
async function localWorker(folder: string, secret: string, requests: Array<{ path: string; bearer?: string }>) {
  const require = createRequire(join(folder, "package.json"));
  const { Miniflare, convertV4MiniflareOptions } = (await import(pathToFileURL(require.resolve("miniflare")).href)) as typeof import("miniflare");
  const config = JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8")) as { compatibility_date: string };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      rootPath: folder,
      modules: true,
      scriptPath: join(folder, "dist", "index.js"),
      compatibilityDate: config.compatibility_date,
      d1Databases: { DB: TRACER_LOCAL_DATABASE_ID },
      resourcePersistencePath: join(folder, ".wrangler", "state", "v3"),
      bindings: { [TRACER_SECRET_NAME]: secret },
    } as never),
  );
  try {
    const out: Array<{ status: number; body: unknown }> = [];
    for (const r of requests) {
      const res = await mf.dispatchFetch(`http://localhost${r.path}`, { headers: r.bearer ? { authorization: `Bearer ${r.bearer}` } : {} });
      const text = await res.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 200);
      }
      out.push({ status: res.status, body });
    }
    return out;
  } finally {
    await mf.dispose();
  }
}

export interface PackedPackage {
  name: string;
  version: string;
  tarball: string;
  files: number;
  stage: string;
  manifest: PackedManifest;
}

/** Packs, checks and stages each listed package (the staged copy differs from the tarball only in `private: false`). */
export function packAndStage(work: string, root: string, list: readonly PublishedPackage[]): PackedPackage[] {
  const out: PackedPackage[] = [];
  const problems: string[] = [];
  for (const { name, dir } of list) {
    const tarball = pnpmPack(join(root, dir), join(work, "tarballs"));
    const files = readTarball(readFileSync(tarball));
    problems.push(...tarballProblems(name, files));
    const manifest = JSON.parse(files.get("package.json")?.toString("utf8") ?? "{}") as PackedManifest;
    const stage = join(work, "stage", name.split("/")[1]!);
    for (const [path, bytes] of files) {
      const target = join(stage, path);
      if (!isInside(target, stage)) throw new Error(`${name}: the tarball names a path outside the package (${path})`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, path === "package.json" ? `${JSON.stringify(stagedManifest(manifest), null, 2)}\n` : bytes);
    }
    out.push({ name, version: String(manifest.version), tarball, files: files.size, stage, manifest });
  }
  fail(problems, "the packed tarballs");
  console.log(`packed and checked ${out.length} packages: ${out.map((p) => `${p.name}@${p.version} (${p.files} files)`).join(", ")}`);
  return out;
}

export interface LocalPublish {
  registry: LocalRegistry;
  packages: PackedPackage[];
}

/**
 * Packs and checks every package on the publish list, starts a local Verdaccio under `work` and publishes the staged
 * copies to it in dependency order, each confirmed in the registry afterwards. The caller stops the registry.
 * `pnpm release -- <version> --publish-dry-run` runs this too.
 */
export async function publishLocally(work: string, root: string = repoRoot, list: readonly PublishedPackage[] = publishList(root)): Promise<LocalPublish> {
  const packages = packAndStage(work, root, list);
  const registry = await startRegistry(join(work, "registry"));
  try {
    for (const pkg of packages) {
      writeFileSync(join(pkg.stage, ".npmrc"), npmrcFor(registry));
      run("npm", ["publish", "--ignore-scripts", "--registry", registry.url, "--tag", "latest"], pkg.stage, work);
      const listed = (await (await fetch(`${registry.url}${pkg.name.replace("/", "%2f")}`)).json()) as { versions?: Record<string, PackedManifest> };
      const published = listed.versions?.[pkg.version];
      if (!published || published.private !== false) throw new Error(`${pkg.name}@${pkg.version} is not in the local registry after the publish`);
    }
  } catch (error) {
    await registry.stop();
    throw error;
  }
  console.log(`published ${packages.length} packages to the local registry: ${packages.map((p) => `${p.name}@${p.version}`).join(", ")}`);
  return { registry, packages };
}

/** Writes an app's files and its .npmrc (the local registry) into `folder` and installs it with npm (no install scripts). */
function installApp(folder: string, files: Record<string, string>, registry: LocalRegistry, work: string): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  writeFileSync(join(folder, ".npmrc"), npmrcFor(registry));
  run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund"], folder, work);
}

/** Runs npx in `folder` and returns its exit status and output. */
function npxOutput(args: string[], folder: string, work: string): { status: number | null; out: string } {
  console.log(`$ npx ${args.join(" ")}`);
  const env = npmEnv(work);
  const result =
    process.platform === "win32"
      ? spawnSync(["npx", ...args].join(" "), { cwd: folder, env, encoding: "utf8", shell: true })
      : spawnSync("npx", args, { cwd: folder, env, encoding: "utf8" });
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}` };
}

/** Story 15.8: installs the app that uses one part of a brick. Run `checkPartsApp` once the registry has stopped. */
export function installPartsApp(folder: string, registry: LocalRegistry, packages: readonly PackedPackage[], pins: Record<string, string>, work: string): void {
  const files = partsAppFiles({
    repoRoot,
    versions: Object.fromEntries(packages.map((p) => [p.name, p.version])),
    pins: { hono: pins.hono!, typescript: pins.typescript! },
    wrangler: WRANGLER_VERSION,
    workersTypes: WORKERS_TYPES_VERSION,
  });
  fail(wholeBrickImports(files), "the parts app's source");
  installApp(folder, files, registry, work);
}

/** Type-checks the parts app and builds each part on its own. */
export function checkPartsApp(folder: string, published: readonly string[], work: string): void {
  fail(installProblems(folder, repoRoot, published, PARTS_PACKAGES), "the parts app's install");
  run("npx", ["--no-install", "tsc", "--noEmit", "-p", "tsconfig.json"], folder, work);
  // The guide says node16 and nodenext find the sub-paths too.
  run("npx", ["--no-install", "tsc", "--noEmit", "-p", "tsconfig.json", "--module", "nodenext", "--moduleResolution", "nodenext"], folder, work);
  const sizes = PARTS_BUILDS.map((part) => {
    const metafile = `${part.outdir}/meta.json`;
    run("npx", ["--no-install", "wrangler", "deploy", part.entry, "--dry-run", "--outdir", part.outdir, "--metafile", metafile], folder, work);
    const meta = JSON.parse(readFileSync(join(folder, metafile), "utf8")) as { inputs?: Record<string, unknown> };
    fail([...metafileProblems(meta, folder, repoRoot, [part.brick]), ...partsBuildProblems(meta, part)], "the parts app's build");
    const code = readFileSync(join(folder, part.outdir, part.entry.replace(/^src\/(.+)\.ts$/, "$1.js")));
    return `${part.brick} ${(code.length / 1024).toFixed(1)} KiB (gzip ${(gzipSync(code).length / 1024).toFixed(1)} KiB)`;
  });
  console.log(`parts app: imports bricks by sub-path only, passes tsc --strict and builds with no route module: ${sizes.join(", ")}`);
}

/** The dry run: everything but the live deploy. Leaves the built tracer app in `<work>/app`. */
async function dryRun(work: string): Promise<{ folder: string; packages: PackedPackage[] }> {
  const list = publishList(repoRoot);
  const published = list.map((p) => p.name);
  const { registry, packages } = await publishLocally(work, repoRoot, list);
  const versions = Object.fromEntries(packages.map((p) => [p.name, p.version]));
  const folder = join(work, "app");
  const allExports = join(work, "all-exports");
  const production = join(work, "production");
  const parts = join(work, "parts");
  const tiers = readBrickTiers(repoRoot);
  const productionNames = productionBricks(tiers).map((id) => `@tangebricks/${id}`);
  try {
    const lock = readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8");
    const { pins, problems } = lockPins(lock, ["hono", "typescript", ...ALL_EXPORTS_PINS]);
    fail(problems, "pinning from pnpm-lock.yaml");

    // 1. The 4.1 tracer app: sdk, telemetry and credit-wallet, run in Miniflare below (and deployed by --live).
    installApp(
      folder,
      tracerAppFiles({
        versions: versions as Record<TracerPackage, string>,
        pins: { hono: pins.hono!, typescript: pins.typescript! },
        wrangler: WRANGLER_VERSION,
        workersTypes: WORKERS_TYPES_VERSION,
      }),
      registry,
      work,
    );

    // 2. Every export subpath of every published package.
    installApp(
      allExports,
      allExportsAppFiles({
        packages: packages.map((p) => publishedExports(p.manifest)),
        pins: { typescript: pins.typescript!, "@types/node": pins["@types/node"]!, "@types/react": pins["@types/react"]!, react: pins.react! },
      }),
      registry,
      work,
    );

    // 3. Every production-tier brick, mounted by the assembler.
    const assembled = assemble(productionBlueprint(tiers), catalog);
    if (!assembled.ok) throw new Error(`the production-bricks app does not assemble:\n  ${assembled.errors.join("\n  ")}`);
    const app = productionAppFiles({
      assembled: assembled.files,
      versions,
      needs: firstPartyNeeds(packages),
      pins: { typescript: pins.typescript! },
      wrangler: WRANGLER_VERSION,
      workersTypes: WORKERS_TYPES_VERSION,
    });
    fail(app.problems, "the production-bricks app");
    installApp(production, app.files, registry, work);

    // 4. One part of a brick, by its sub-path.
    installPartsApp(parts, registry, packages, pins, work);
  } finally {
    await registry.stop();
  }
  // The registry's token is no use once it has stopped; each app keeps only the registry address.
  for (const dir of [folder, allExports, production, parts]) writeFileSync(join(dir, ".npmrc"), `registry=${registry.url}\n`);

  // 1. The tracer app.
  fail(installProblems(folder, repoRoot, published, TRACER_PACKAGE_NAMES), "the tracer app's install");
  mkdirSync(join(folder, "migrations"), { recursive: true });
  const migrations = shippedMigrations(folder);
  if (migrations.length === 0) throw new Error("the installed credit-wallet ships no migrations");
  for (const m of migrations) writeFileSync(join(folder, "migrations", m.name), m.sql);

  run("npx", ["--no-install", "tsc", "--noEmit", "-p", "tsconfig.json"], folder, work);
  run("npx", ["--no-install", "wrangler", "deploy", "--dry-run", "--outdir", "dist", "--metafile", "dist/meta.json"], folder, work);
  const bundle = join(folder, "dist", "index.js");
  if (!existsSync(bundle)) throw new Error("wrangler wrote no dist/index.js");
  fail(
    metafileProblems(
      JSON.parse(readFileSync(join(folder, "dist", "meta.json"), "utf8")) as { inputs?: Record<string, unknown> },
      folder,
      repoRoot,
      TRACER_PACKAGE_NAMES,
    ),
    "the tracer app's build",
  );

  // The built Worker, run locally on a D1 migrated by wrangler with the shipped migrations.
  const applied = await appWrangler(folder, ["d1", "migrations", "apply", TRACER_DATABASE, "--local"], cleanEnv(process.env));
  if (applied.status !== 0) throw new Error(`wrangler d1 migrations apply --local failed:\n${applied.out.slice(-1500)}`);
  const secret = randomBytes(32).toString("hex");
  const [noSecret, wrong, withSecret, tracer] = await localWorker(folder, secret, [
    { path: "/v1/wallet" },
    { path: "/v1/wallet", bearer: randomBytes(32).toString("hex") },
    { path: "/v1/wallet", bearer: secret },
    { path: "/v1/tracer", bearer: secret },
  ]);
  const balance = withSecret!.body as { currentBalanceMilli?: unknown };
  if (noSecret!.status !== 401 || wrong!.status !== 401)
    throw new Error(`the local Worker answered ${noSecret!.status}/${wrong!.status} without the secret, not 401`);
  if (withSecret!.status !== 200 || balance.currentBalanceMilli !== 0)
    throw new Error(`the local Worker answered ${withSecret!.status} with the secret: ${JSON.stringify(withSecret!.body)}`);
  if (tracer!.status !== 200 || (tracer!.body as { sdk?: unknown }).sdk !== 1.5)
    throw new Error(`GET /v1/tracer answered ${tracer!.status}: ${JSON.stringify(tracer!.body)}`);
  console.log("tracer app: 401 without the secret or with a wrong one; 200 and a zero balance with it; each package's dist runs");

  // 2. The all-exports app: every subpath type-checks strictly, and the installed command line runs.
  fail(installProblems(allExports, repoRoot, published, published), "the all-exports app's install");
  run("npx", ["--no-install", "tsc", "--noEmit", "-p", "tsconfig.json"], allExports, work);
  const help = npxOutput(["--no-install", "tangebricks", "--help"], allExports, work);
  if (help.status !== 0 || !help.out.includes("usage: tangebricks"))
    throw new Error(`npx tangebricks --help exited ${help.status} in the all-exports app:\n${help.out.slice(-1500)}`);
  const subpaths = packages.reduce((n, p) => n + publishedExports(p.manifest).subpaths.length, 0);
  console.log(`all-exports app: ${subpaths} export subpaths of ${packages.length} packages pass tsc --strict; npx tangebricks --help exits 0`);

  // 3. The production-bricks app: installs, type-checks and builds.
  fail(installProblems(production, repoRoot, published, productionNames), "the production-bricks app's install");
  run("npx", ["--no-install", "tsc", "--noEmit", "-p", "tsconfig.json"], production, work);
  run("npx", ["--no-install", "wrangler", "deploy", "--dry-run", "--outdir", "dist", "--metafile", "dist/meta.json"], production, work);
  if (!existsSync(join(production, "dist", "index.js"))) throw new Error("wrangler wrote no dist/index.js for the production-bricks app");
  fail(
    metafileProblems(
      JSON.parse(readFileSync(join(production, "dist", "meta.json"), "utf8")) as { inputs?: Record<string, unknown> },
      production,
      repoRoot,
      productionNames,
    ),
    "the production-bricks app's build",
  );
  const productionCode = readFileSync(join(production, "dist", "index.js"));
  console.log(
    `production-bricks app: ${productionNames.length} bricks pass tsc --strict and wrangler deploy --dry-run; every bundled @tangebricks file is dist/; dist/index.js ${(productionCode.length / 1024).toFixed(1)} KiB (gzip ${(gzipSync(productionCode).length / 1024).toFixed(1)} KiB)`,
  );

  // 4. The parts app.
  checkPartsApp(parts, published, work);

  const code = readFileSync(bundle);
  console.log(
    `registry check PASS: ${packages.length} packages published to a local registry and checked; four apps installed with npm outside the repository pass tsc --strict, and the tracer, production-bricks and parts apps build with wrangler deploy --dry-run; tracer dist/index.js ${(code.length / 1024).toFixed(1)} KiB (gzip ${(gzipSync(code).length / 1024).toFixed(1)} KiB)`,
  );
  return { folder, packages };
}

/** The live result as committed evidence: redacted, checked for every secret, then written and recorded. */
function writeLiveEvidence(result: RegistryLiveResult, packages: PackedPackage[]): string {
  const subdomain = result.url ? accountSubdomainOf(result.url) : undefined;
  const body = redactWorkersDevSubdomains({
    story: "4.1",
    commandStartedAt: result.commandStartedAt,
    completed: result.completed,
    ...(result.stoppedBecause ? { stoppedBecause: result.stoppedBecause } : {}),
    mechanism:
      "pnpm pack (prepack builds dist/) -> staged copy with private:false -> local Verdaccio (no uplink for @tangebricks) -> npm install in a folder outside the repository -> tsc --strict and wrangler deploy --dry-run -> the app's own wrangler, through a local proxy into the run's guard, creates a D1 database, applies the shipped migrations remotely and deploys a workers.dev preview with a random bearer secret -> checks -> teardown from the ledger.",
    // The drill deploys only the tracer app, so the evidence names only its packages.
    packages: packages.filter((p) => TRACER_PACKAGE_NAMES.includes(p.name)).map((p) => ({ name: p.name, version: p.version, files: p.files })),
    names: result.names,
    url: result.url ?? null,
    checks: result.checks,
    proxy: { forwarded: result.proxy.forwarded, refusals: result.proxy.refusals },
    calls: result.calls.map((c) => ({ phase: c.phase, method: c.method, path: c.path, status: c.status, write: c.write })),
    teardown: result.teardown,
  });
  const text = JSON.stringify(body);
  const hits = findSecrets(text, result.secrets);
  if (hits.length > 0) throw new Error(`refusing to write the evidence: it contains ${hits.join(" and ")}`);
  if (subdomain && text.includes(subdomain)) throw new Error("refusing to write the evidence: it contains the account's workers.dev subdomain");
  const dir = join(repoRoot, "evidence", "deployed");
  const stamp = result.commandStartedAt.replace(/[:.]/g, "-");
  const target = result.completed ? join(dir, RESULT_FILE) : join(dir, "attempts", `${stamp}-${RESULT_FILE}`);
  if (result.completed && existsSync(target)) {
    mkdirSync(join(dir, "attempts"), { recursive: true });
    const previous = JSON.parse(readFileSync(target, "utf8")) as { commandStartedAt?: string };
    renameSync(target, join(dir, "attempts", `${String(previous.commandStartedAt ?? stamp).replace(/[:.]/g, "-")}-${RESULT_FILE}`));
  }
  writeEvidence(target, body, stampEvidence("scripts/registry-check.ts --live"));
  const integrity = recordLiveIntegrity(repoRoot);
  if (!integrity.ok) throw new Error(`evidence:record-live refused: ${integrity.errors.join("; ")}`);
  return target;
}

function stateFolder(argv: string[]): string {
  const flag = argv.indexOf("--state-dir");
  const arg = flag >= 0 ? argv[flag + 1] : undefined;
  if (!arg) throw new Error("--state-dir <folder outside the repository> is required with --live and --teardown: the ledger is kept there");
  const dir = resolve(arg);
  if (isInside(dir, repoRoot)) throw new Error("the state folder must be outside the repository");
  return dir;
}

export async function main(argv: string[]): Promise<number> {
  const live = argv.includes("--live");
  const teardownOnly = argv.includes("--teardown");
  const keep = argv.includes("--keep");
  let credentials: { token: string; accountId: string } | undefined;
  let ledgerPath: string | undefined;
  try {
    if (live || teardownOnly) {
      credentials = loadCredentials(process.env);
      ledgerPath = join(stateFolder(argv), "ledger.json");
    }
  } catch (error) {
    console.error(error instanceof CredentialsError ? error.message : `registry check refused: ${(error as Error).message}`);
    return 2;
  }
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  // The live code (the guard, the proxy, the ledger) is loaded only for a live run.
  const liveModules = async () => ({ ...(await import("./lib/registry-live.ts")), ...(await import("./lib/eject-drill-run.ts")) });
  if (teardownOnly) {
    const { runRegistryTeardown } = await liveModules();
    const { removed, leftBehind } = await runRegistryTeardown({
      credentials: credentials!,
      cloudflareFetch: (r) => fetch(r),
      ledgerStore: fileStore(ledgerPath!),
      sleep,
    });
    console.log(removed.length === 0 ? "nothing to remove" : `removed ${removed.join(", ")}`);
    if (leftBehind.length === 0) return 0;
    console.error(`teardown left: ${leftBehind.join(", ")}`);
    return 1;
  }

  const work = realpathSync(mkdtempSync(join(tmpdir(), "px-registry-")));
  try {
    if (isInside(work, repoRoot) || isInside(repoRoot, work)) throw new Error(`${work} must be outside the repository (${repoRoot})`);
    const { folder, packages } = await dryRun(work);
    if (!live) return 0;
    const { runRegistryLive, childEnv } = await liveModules();

    // A finished ledger is kept beside the new one, and the new run gets a new suffix.
    const store = fileStore(ledgerPath!);
    const previous = store.read();
    if (previous && previous.entries.every((e) => e.status === "removed"))
      renameSync(ledgerPath!, `${ledgerPath}.${new Date().toISOString().replace(/[:.]/g, "-")}.done`);
    const result = await runRegistryLive({
      credentials: credentials!,
      cloudflareFetch: (request) => fetch(request),
      workerFetch: (request) => fetch(new Request(request, { signal: AbortSignal.timeout(20_000) })),
      ledgerStore: store,
      folder,
      wrangler: (args, env) => appWrangler(folder, args, { ...childEnv(process.env), ...env }),
      randomHex: (bytes) => randomBytes(bytes).toString("hex"),
      sleep,
      pollTimeoutMs: 120_000,
      pollIntervalMs: 3_000,
      log: (line) => console.log(redactWorkersDevSubdomains(line)),
    });
    const written = writeLiveEvidence(result, packages);
    console.log(
      `evidence: ${written
        .slice(repoRoot.length + 1)
        .split("\\")
        .join("/")}`,
    );
    console.log(
      result.completed
        ? "registry check --live PASS: teardown left nothing"
        : `registry check --live FAILED: ${redactWorkersDevSubdomains(result.stoppedBecause ?? "")}`,
    );
    return result.completed ? 0 : 1;
  } catch (error) {
    console.error(`registry check failed: ${(error as Error).message}`);
    return 1;
  } finally {
    // npm's throwaway cache goes even with --keep: only the apps are worth keeping.
    rmSync(join(work, NPM_CACHE_DIR), { recursive: true, force: true });
    if (keep) console.log(`kept ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
