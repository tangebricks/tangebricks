#!/usr/bin/env node
/**
 * scripts/upgrade-check.ts (`pnpm upgrade:check`, story 4.31)
 *
 * Proves `npm run upgrade` (`npx @tangebricks/cli@latest upgrade`) in an app made by `npm create`, against a local
 * registry, outside this repository. Nothing is deployed and nothing is published to the real npm registry.
 *
 * 1. The publish list goes to a local Verdaccio (registry-check.ts's `publishLocally`), and `npm create` makes the
 *    default app there, installed, with no Cloudflare login; the app is committed to a git repository of its own.
 * 2. A fixture next major of one brick is published (a version and a CHANGELOG section, nothing else). `npm run upgrade`
 *    lists it as a refused MAJOR and changes nothing; `npm run upgrade -- --apply` refuses it, exits 1 and changes nothing.
 * 3. A fixture patch of another brick is published (a version, a CHANGELOG section and one additive migration).
 *    `npm run upgrade -- --apply` takes it and still refuses the major: package.json and project.json name the new
 *    version, the migration is appended after the app's highest counter and registered in MIGRATIONS, and only those
 *    files (and package-lock.json) changed; the local D1 has it (`wrangler d1 migrations list --local` has nothing
 *    left), and `npm run typecheck`, `npm test` and `npm run dev` (GET /readyz 200) pass.
 *    Story 14.16: the patch is built with a newer hono than the app and its other bricks (the newest patch on
 *    npm, when there is one), so the app's own hono pin must move with it and node_modules must hold one hono.
 * 4. `npm run upgrade -- --apply --accept-major <brick>` takes the major; `npm run typecheck` and `npm test` pass.
 *
 * Usage: node scripts/upgrade-check.ts [--keep]
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareSemver } from "../packages/assembler/src/index.ts";
import { registryEnv, runNpm } from "../packages/cli/src/index.ts";
import { freePort, npmCreate, stopTree } from "./create-check.ts";
import { waitFor200, withoutCloudflareLogin } from "./lib/create-check.ts";
import { isInside } from "./lib/registry-tracer.ts";
import { appHashes, changedFiles, makeFixtureRelease, patchChangeProblems } from "./lib/upgrade-check.ts";
import { NPM_CACHE_DIR, npmEnv, npmrcFor, publishLocally } from "./registry-check.ts";
import type { LocalRegistry, PackedPackage } from "./registry-check.ts";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
/** The brick the fixture patch moves (with an additive migration), and the one the fixture major moves. */
const PATCH_BRICK = "audit-trail";
const MAJOR_BRICK = "vector-memory";
const MIGRATION = { file: "9001_upgrade_check.sql", sql: "CREATE TABLE IF NOT EXISTS upgrade_check_rows (id TEXT PRIMARY KEY);\n" };

function bump(version: string, part: "major" | "patch"): string {
  const [major, minor, patch] = version.split("-")[0]!.split(".").map(Number) as [number, number, number];
  return part === "major" ? `${major + 1}.0.0` : `${major}.${minor}.${patch + 1}`;
}

function run(command: "npm" | "npx", args: string[], cwd: string, env: NodeJS.ProcessEnv): { status: number | null; out: string } {
  console.log(`$ ${command} ${args.join(" ")}`);
  const ran = runNpm(command, args, cwd, "pipe", env);
  const out = `${ran.output ?? ""}${ran.error?.message ?? ""}`;
  console.log(out.trim());
  return { status: ran.error ? null : ran.status, out };
}

function must(command: "npm" | "npx", args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const ran = run(command, args, cwd, env);
  if (ran.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${ran.status}`);
  return ran.out;
}

function git(args: string[], cwd: string): void {
  const ran = spawnSync("git", ["-c", "user.name=upgrade-check", "-c", "user.email=upgrade-check@tangebricks.test", ...args], { cwd, encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`git ${args.join(" ")} exited ${ran.status}: ${ran.stderr}`);
}

/** Publishes a fixture release of `pkg` to the local registry. */
function publishFixture(pkg: PackedPackage, release: Parameters<typeof makeFixtureRelease>[2], work: string, registry: LocalRegistry): void {
  const out = join(work, "fixtures", `${pkg.name.split("/")[1]}-${release.version}`);
  makeFixtureRelease(pkg.stage, out, release);
  writeFileSync(join(out, ".npmrc"), npmrcFor(registry));
  must("npm", ["publish", "--ignore-scripts", "--registry", registry.url, "--tag", "latest"], out, npmEnv(work));
  console.log(`published the fixture ${pkg.name}@${release.version}`);
}

/** Every hono in the app's node_modules, from its lockfile. */
const honoCopies = (folder: string): string[] => {
  const lock = JSON.parse(readFileSync(join(folder, "package-lock.json"), "utf8")) as { packages: Record<string, { version?: string }> };
  return Object.entries(lock.packages).flatMap(([path, p]) => (path.endsWith("node_modules/hono") ? [`${path}@${p.version}`] : []));
};

/** The newest hono patch of `current`'s minor on the registry, when it is newer than `current`. */
function newerHono(current: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const found: unknown = JSON.parse(must("npm", ["view", `hono@~${current}`, "version", "--json"], cwd, env));
  const newest = [found].flat().map(String).sort(compareSemver).pop();
  return newest !== undefined && compareSemver(newest, current) > 0 ? newest : undefined;
}

const pins = (folder: string) => (JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies;
const lockVersion = (folder: string, id: string) =>
  (JSON.parse(readFileSync(join(folder, "project.json"), "utf8")) as { bricks: Array<{ id: string; version: string }> }).bricks.find((b) => b.id === id)
    ?.version;

/** `npm run dev` on a free port until GET /readyz answers 200; stopped at the end. */
async function readyz(folder: string, env: NodeJS.ProcessEnv): Promise<void> {
  const port = await freePort();
  const args = ["run", "dev", "--", "--port", String(port), "--ip", "127.0.0.1"];
  console.log(`$ npm ${args.join(" ")}`);
  const child =
    process.platform === "win32"
      ? spawn(`npm ${args.join(" ")}`, { cwd: folder, env, shell: true, stdio: ["ignore", "pipe", "pipe"] })
      : spawn("npm", args, { cwd: folder, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (c: Buffer) => (out += c.toString("utf8")));
  child.stderr!.on("data", (c: Buffer) => (out += c.toString("utf8")));
  try {
    const status = await waitFor200(`http://127.0.0.1:${port}/readyz`, {
      fetch: (url) => fetch(url, { signal: AbortSignal.timeout(10_000) }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      timeoutMs: 240_000,
      intervalMs: 2_000,
      alive: () => child.exitCode === null,
    });
    if (status !== 200) throw new Error(`npm run dev: GET /readyz answered ${status}, not 200:\n${out.slice(-3000)}`);
  } finally {
    await stopTree(child);
  }
}

export async function main(argv: string[]): Promise<number> {
  const keep = argv.includes("--keep");
  const work = realpathSync(mkdtempSync(join(tmpdir(), "px-upgrade-")));
  const passed: string[] = [];
  try {
    if (isInside(work, repoRoot) || isInside(repoRoot, work)) throw new Error(`${work} must be outside the repository (${repoRoot})`);
    const { registry, packages } = await publishLocally(join(work, "registry-work"), repoRoot);
    try {
      const find = (id: string) => {
        const pkg = packages.find((p) => p.name === `@tangebricks/${id}`);
        if (!pkg) throw new Error(`@tangebricks/${id} is not on the publish list`);
        return pkg;
      };
      const patchPkg = find(PATCH_BRICK);
      const majorPkg = find(MAJOR_BRICK);
      const home = join(work, "home");
      mkdirSync(home, { recursive: true });
      const env = withoutCloudflareLogin({ ...npmEnv(work, registryEnv(registry.url)), npm_config_yes: "true" }, home);
      const apps = join(work, "apps");
      mkdirSync(apps, { recursive: true });

      // 1. The app, from the local registry, in a git repository of its own.
      const created = npmCreate(apps, ["upgrade-app"], env);
      if (created.status !== 0) throw new Error(`npm create exited ${created.status}`);
      const folder = join(apps, "upgrade-app");
      for (const id of [PATCH_BRICK, MAJOR_BRICK])
        if (pins(folder)[`@tangebricks/${id}`] === undefined) throw new Error(`the default app has no @tangebricks/${id}`);
      if (pins(folder)[patchPkg.name] !== patchPkg.version || pins(folder)[majorPkg.name] !== majorPkg.version)
        throw new Error("the created app does not pin the published versions");
      git(["init", "-q"], folder);
      git(["add", "-A"], folder);
      git(["commit", "-q", "-m", "created"], folder);
      passed.push(`npm create: ${folder} with ${patchPkg.name}@${patchPkg.version} and ${majorPkg.name}@${majorPkg.version}, committed`);

      // 2. A next major: listed, refused under --apply, nothing changed.
      const majorVersion = bump(majorPkg.version, "major");
      publishFixture(majorPkg, { version: majorVersion, notes: "a fixture major from upgrade:check" }, work, registry);
      const start = appHashes(folder);
      const dry = run("npm", ["run", "upgrade"], folder, env);
      if (dry.status !== 0) throw new Error(`npm run upgrade exited ${dry.status}`);
      if (!dry.out.includes(`${majorPkg.name} ${majorPkg.version} -> ${majorVersion} (MAJOR): refused`) || !dry.out.includes(`--accept-major ${MAJOR_BRICK}`))
        throw new Error("npm run upgrade did not list the major as refused, naming --accept-major");
      const refused = run("npm", ["run", "upgrade", "--", "--apply"], folder, env);
      if (refused.status !== 1) throw new Error(`npm run upgrade -- --apply with only an unaccepted major exited ${refused.status}, not 1`);
      const unchanged = changedFiles(start, appHashes(folder));
      if (unchanged.length > 0) throw new Error(`the refused upgrade changed ${unchanged.join(", ")}`);
      passed.push(`${majorPkg.name}@${majorVersion}: listed as a refused MAJOR by the dry run; --apply exits 1; nothing changed`);

      // 3. A patch with an additive migration: applied, the major still refused.
      const patchVersion = bump(patchPkg.version, "patch");
      const hono = newerHono(pins(folder).hono!, folder, env);
      const patch = { version: patchVersion, notes: "a fixture patch from upgrade:check", migration: MIGRATION, ...(hono ? { hono } : {}) };
      publishFixture(patchPkg, patch, work, registry);
      const applied = run("npm", ["run", "upgrade", "--", "--apply"], folder, env);
      if (applied.status !== 0) throw new Error(`npm run upgrade -- --apply exited ${applied.status}`);
      const changed = changedFiles(start, appHashes(folder));
      const problems = patchChangeProblems(changed, PATCH_BRICK, MIGRATION.file);
      if (pins(folder)[patchPkg.name] !== patchVersion || lockVersion(folder, PATCH_BRICK) !== patchVersion)
        problems.push(`package.json or project.json does not name ${patchPkg.name}@${patchVersion}`);
      const copies = honoCopies(folder);
      if (hono && pins(folder).hono !== hono) problems.push(`package.json pins hono ${pins(folder).hono}, not the patch's ${hono}`);
      if (copies.length !== 1) problems.push(`node_modules holds ${copies.length} copies of hono: ${copies.join(", ")}`);
      if (pins(folder)[majorPkg.name] !== majorPkg.version) problems.push("the major was applied without --accept-major");
      const migration = changed.find((p) => p.startsWith("migrations/"));
      const name = migration?.slice("migrations/".length);
      if (name && !readFileSync(join(folder, "src", "index.ts"), "utf8").includes(`"name": "${name}"`)) problems.push(`MIGRATIONS does not list ${name}`);
      if (problems.length > 0) throw new Error(`the applied patch:\n  ${problems.join("\n  ")}`);
      const listed = must("npx", ["wrangler", "d1", "migrations", "list", "DB", "--local"], folder, env);
      if (!/No migrations to apply/i.test(listed)) throw new Error("the local D1 still has migrations to apply after the upgrade");
      must("npm", ["run", "typecheck"], folder, env);
      must("npm", ["test"], folder, env);
      await readyz(folder, env);
      git(["add", "-A"], folder);
      git(["commit", "-q", "-m", "patch"], folder);
      passed.push(
        `${patchPkg.name}@${patchVersion}: --apply took it (major still refused): pins, project.json, ${migration} and its MIGRATIONS entry, ` +
          `applied to the local D1; ${hono ? `the app's hono raised to ${hono}` : "npm has no newer hono to test with"}, one copy; typecheck, npm test and npm run dev (GET /readyz 200) pass`,
      );

      // 4. The major, accepted.
      must("npm", ["run", "upgrade", "--", "--apply", "--accept-major", MAJOR_BRICK], folder, env);
      if (pins(folder)[majorPkg.name] !== majorVersion || lockVersion(folder, MAJOR_BRICK) !== majorVersion)
        throw new Error(`--accept-major ${MAJOR_BRICK} did not move it to ${majorVersion}`);
      must("npm", ["run", "typecheck"], folder, env);
      must("npm", ["test"], folder, env);
      passed.push(`${majorPkg.name}@${majorVersion}: --apply --accept-major ${MAJOR_BRICK} took it; typecheck and npm test pass`);
    } finally {
      await registry.stop();
    }
    console.log(`upgrade check PASS (local registry, outside the repository, nothing deployed):\n  ${passed.join("\n  ")}`);
    return 0;
  } catch (error) {
    console.error(`upgrade check failed: ${(error as Error).message}`);
    return 1;
  } finally {
    for (const cache of [join(work, NPM_CACHE_DIR), join(work, "registry-work", NPM_CACHE_DIR)]) rmSync(cache, { recursive: true, force: true });
    if (keep) console.log(`kept ${work}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
