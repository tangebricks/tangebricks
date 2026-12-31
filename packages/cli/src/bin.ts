#!/usr/bin/env node
// The `tangebricks` command line (also installed as `projectx`, its old name).
//
//   pnpm tangebricks eject <blueprint-file-or-preset> --out <dir> [--vendor] [--registry <url>] [--force] [--no-lockfile] [--date YYYY-MM-DD] [--allow-stub-identity]
//
// By default (story 4.3) the ejected app depends on the published @tangebricks/* packages its code imports, at their
// versions, and package-lock.json is resolved against the npm registry in effect; `--registry <url>` names another one
// for that resolution only (it is never written into the folder). `--vendor` copies the packages into vendor/ instead.
//
// <blueprint-file-or-preset> is a blueprint JSON file, a Studio export (the JSON Studio's export gives), or the name of a preset in presets/ (for example
// `reference-ai-saas` for presets/reference-ai-saas.blueprint.json). Relative paths are read from the folder the command
// was started in (pnpm passes it as INIT_CWD), not from the repository root that pnpm runs scripts in.
//
// Story 4.16: installed from npm (no repository around it), the command reads the release index and the presets this
// release carries (dist/release/, first-party.ts) instead of the repository's packages and presets/.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { catalog } from "@tangebricks/assembler/catalog";
import { toAssemblerBlueprint } from "@tangebricks/blueprint";
import type { BlueprintState } from "@tangebricks/blueprint";
import { addAccount } from "./add-account.ts";
import { addClient } from "./add-client.ts";
import { upgradeApp } from "./app-upgrade.ts";
import { planEject } from "./eject.ts";
import { firstPartySource, presetNames, presetsDir } from "./first-party.ts";
import { cleanEnv, lockFolder, registryEnv, writeEject } from "./write.ts";

const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
/** Story 4.16: the release index and presets the published command line carries (dist/release/, beside dist/bin.js). */
const releaseDir = fileURLToPath(new URL("./release/", import.meta.url));

const USAGE =
  "usage: tangebricks eject <blueprint-file-or-preset> --out <dir> [--vendor] [--registry <url>] [--force] [--no-lockfile] [--date YYYY-MM-DD] [--allow-stub-identity]\n       tangebricks upgrade [--apply] [--accept-major <brick>]... (in an app's folder)\n       tangebricks client (in an app's folder: adds the typed API client)\n       tangebricks account (in an app's folder: adds sign-in and account pages)";

export interface EjectArgs {
  input: string;
  out: string;
  force: boolean;
  lockfile: boolean;
  date?: string;
  allowStubIdentity: boolean;
  /** Story 4.3: copy the packages into vendor/ (`--vendor`) instead of depending on their published versions. */
  vendor: boolean;
  /** Story 4.3: the registry package-lock.json is resolved against (`--registry`); never written into the folder. */
  registry?: string;
}

/** Parses `eject` arguments; a string is the problem. */
export function parseEjectArgs(argv: string[]): EjectArgs | string {
  let input: string | undefined;
  let out: string | undefined;
  let date: string | undefined;
  let force = false;
  let lockfile = true;
  let allowStubIdentity = false;
  let vendor = false;
  let registry: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--out") out = argv[++i];
    else if (arg === "--vendor") vendor = true;
    else if (arg === "--registry") {
      registry = argv[++i];
      if (!registry || !/^https?:\/\/[^\s"']+$/.test(registry)) return "--registry needs an http(s) URL";
    } else if (arg === "--date") date = argv[++i];
    else if (arg === "--force") force = true;
    else if (arg === "--no-lockfile") lockfile = false;
    else if (arg === "--allow-stub-identity") allowStubIdentity = true;
    else if (arg.startsWith("--")) return `unknown option ${arg}`;
    else if (input === undefined) input = arg;
    else return `unexpected argument ${arg}`;
  }
  if (!input) return "name a blueprint file or preset";
  if (!out) return "--out <dir> is required";
  if (registry && vendor) return "--registry is for registry mode; --vendor installs nothing from a registry of Tangebricks packages";
  if (registry && !lockfile) return "--registry is only used to resolve package-lock.json, and --no-lockfile writes none";
  return { input, out, force, lockfile, allowStubIdentity, vendor, ...(date ? { date } : {}), ...(registry ? { registry } : {}) };
}

/** The folder the user started the command in: pnpm runs scripts from the repository root and passes it as INIT_CWD. */
export function userCwd(env: NodeJS.ProcessEnv = process.env): string {
  return env.INIT_CWD && env.INIT_CWD.length > 0 ? env.INIT_CWD : process.cwd();
}

/**
 * The blueprint file an input names: the path (relative to the user's folder), or <presets>/<name>.blueprint.json, where
 * <presets> is the repository's presets/ or, installed from npm, the presets the release carries.
 */
export function blueprintPath(
  input: string,
  root: string = repoRoot,
  cwd: string = userCwd(),
  presets: string = presetsDir(root, releaseDir),
): string | undefined {
  const asPath = resolve(cwd, input);
  if (existsSync(asPath)) return asPath;
  const preset = join(presets, `${input}.blueprint.json`);
  return existsSync(preset) ? preset : undefined;
}

/**
 * The blueprint an input file holds. A Studio export (Studio's Export button, or GET /api/projects/<id>/export: a
 * blueprint state with `exportedRevision`) becomes the blueprint Studio itself assembles and deploys; anything else is
 * passed on as it is (the assembler checks it).
 */
export function blueprintFromInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input) || !("exportedRevision" in input)) return input;
  const { exportedRevision: _revision, ...state } = input as Record<string, unknown>;
  return toAssemblerBlueprint(state as unknown as BlueprintState);
}

function runEject(argv: string[], env: NodeJS.ProcessEnv): number {
  const args = parseEjectArgs(argv);
  if (typeof args === "string") {
    console.error(`tangebricks eject: ${args}\n${USAGE}`);
    return 2;
  }
  const path = blueprintPath(args.input);
  if (!path) {
    const names = presetNames(presetsDir(repoRoot, releaseDir));
    console.error(`tangebricks eject: "${args.input}" is neither a blueprint file nor a preset (presets: ${names.join(", ") || "none found"})`);
    return 2;
  }
  const source = firstPartySource(repoRoot, releaseDir);
  if (typeof source === "string") {
    console.error(`tangebricks eject: ${source}`);
    return 1;
  }
  let blueprint: unknown;
  try {
    blueprint = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(`tangebricks eject: ${path} is not valid JSON (${(error as Error).message})`);
    return 1;
  }
  try {
    blueprint = blueprintFromInput(blueprint);
  } catch (error) {
    console.error(`tangebricks eject: ${path} is not a valid Studio export (${(error as Error).message})`);
    return 1;
  }
  const plan = planEject({
    blueprint,
    catalog,
    repoRoot,
    source,
    date: args.date ?? new Date().toISOString().slice(0, 10),
    allowStubIdentity: args.allowStubIdentity,
    lockfile: args.lockfile,
    mode: args.vendor ? "vendor" : "registry",
  });
  if (!plan.ok) {
    console.error(`tangebricks eject: refused\n  ${plan.errors.join("\n  ")}`);
    return 1;
  }
  const out = resolve(userCwd(), args.out);
  const problems = writeEject(out, plan.files, { force: args.force, ...(source.kind === "repository" ? { repoRoot } : {}) });
  if (problems.length > 0) {
    console.error(`tangebricks eject: ${out} failed\n  ${problems.join("\n  ")}`);
    return 1;
  }
  for (const warning of plan.warnings) console.warn(`warning: ${warning}`);
  // --vendor resolves exactly as before story 4.3; only registry mode passes the registry (and npm's cache) in effect.
  const npmEnv = plan.mode === "registry" ? registryEnv(args.registry, env) : cleanEnv(env);
  const lock: { problem?: string; missing?: string[] } = args.lockfile ? lockFolder(out, "pipe", npmEnv) : { problem: "--no-lockfile" };
  if (lock.missing && plan.mode === "registry") {
    console.error(
      `tangebricks eject: ${lock.problem}\n` +
        `  ${out} was written without package-lock.json. Eject again with --vendor (copies the Tangebricks packages into the folder),\n` +
        "  or with --no-lockfile (resolve later, once the packages are on the registry), or name the registry that has them with --registry <url>.",
    );
    return 1;
  }
  const lockProblem = lock.problem;
  if (lockProblem && args.lockfile) console.warn(`warning: no package-lock.json: ${lockProblem}`);
  const packages =
    plan.mode === "vendor"
      ? `vendored ${plan.vendored.join(", ")}`
      : `from the registry: ${Object.entries(plan.registry)
          .map(([name, version]) => `${name}@${version}`)
          .join(", ")}`;
  console.log(
    `ejected ${plan.project} to ${out}: ${Object.keys(plan.files).length} files, ${packages}\n` +
      `next: cd ${out} && ${lockProblem ? "npm install" : "npm ci"} && npx wrangler dev\n` +
      "taking over the database of an app deployed with Tangebricks: set database_id in wrangler.jsonc, then npm run adopt-database -- --remote (README)",
  );
  return 0;
}

/** The command; `env` is the environment npm runs in (tests pass their own). */
export function main(argv: string[], env: NodeJS.ProcessEnv = process.env): number {
  const [command, ...rest] = argv;
  if (command === "eject") return runEject(rest, env);
  if (command === "client") return addClient(rest, process.cwd());
  if (command === "account") return addAccount(rest, process.cwd());
  if (command === "upgrade") return upgradeApp(rest, process.cwd(), env);
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  console.error(command ? `tangebricks: unknown command "${command}"\n${USAGE}` : USAGE);
  return 2;
}

/**
 * Whether this module is the command: process.argv[1] names it, directly or (an installed package's bin, story 4.2)
 * through a node_modules/.bin link, so both sides are compared as real paths.
 */
function isCommand(argv1: string | undefined): boolean {
  if (!argv1) return false;
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return real(resolve(argv1)) === real(fileURLToPath(import.meta.url));
}

if (isCommand(process.argv[1])) process.exitCode = main(process.argv.slice(2));
