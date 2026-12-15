/**
 * Story 4.16: `tangebricks eject` run from an npm install, outside the repository (part of `pnpm eject:check`).
 *
 * With the publish list already on a local registry, installs @tangebricks/cli from it into a new folder (no repository
 * around it), and runs its own `tangebricks eject` twice: (a) a hand-written blueprint with two tables, (b) a preset by name
 * (the presets ship with the CLI). Each app is then installed with `npm ci --ignore-scripts`, type-checked under its strict
 * tsconfig and built with wrangler; it must have no vendor/ and depend on each @tangebricks package at the version the
 * registry holds. The MCP tool list of the app is not checked here (story 4.17).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runNpm } from "../../packages/cli/src/index.ts";

/** The hand-written blueprint: sign-in, workspaces, an email sender for sign-in codes, and two tables. */
const TWO_TABLE_BLUEPRINT = {
  project: "two-tables",
  identity: "core-auth",
  bricks: ["multi-workspace", "core-auth", "omnichannel-outbound", "dynamic-entities"],
  entities: [
    {
      name: "customers",
      fields: [
        { name: "name", type: "text", required: true },
        { name: "email", type: "text" },
      ],
    },
    {
      name: "orders",
      fields: [
        { name: "total", type: "number", required: true },
        { name: "status", type: "enum", values: ["open", "paid"] },
      ],
    },
  ],
};
/** The preset ejected by name: the reference app, which names its identity brick (a preset that names none is refused, as in the repo). */
const OUTSIDE_PRESET = "reference-ai-saas";

function step(command: "npm" | "npx", args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  console.log(`$ ${command} ${args.join(" ")}   (in ${cwd})`);
  const { status, error } = runNpm(command, args, cwd, "inherit", env);
  if (error || status !== 0) throw new Error(`${command} ${args.join(" ")} ${error ? `could not run (${error.message})` : `exited ${status}`}`);
}

/** Problems with an ejected app's package.json: vendor/, or a @tangebricks dependency not at the published version. */
function ejectedDependencyProblems(folder: string, published: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  if (existsSync(join(folder, "vendor"))) problems.push(`${folder} has a vendor/ folder`);
  const deps = (JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {};
  const ours = Object.entries(deps).filter(([name]) => name.startsWith("@tangebricks/"));
  if (ours.length === 0) problems.push(`${folder}/package.json names no @tangebricks package`);
  for (const [name, version] of ours)
    if (published.get(name) !== version) problems.push(`${name}@${version} is not the published version (${published.get(name) ?? "not published"})`);
  return problems;
}

/**
 * Runs the outside eject in `work` (a new folder outside the repository) against the registry `env` names
 * (npm_config_registry and a throwaway npm cache). `published` maps each package on the registry to its version.
 * `folderProblems` runs on each app after its build (the registry address leaks and eject's folder self-check, as for the
 * registry runs). Returns one line per app that passed; throws on the first failure.
 */
export function ejectFromInstalledCli(
  work: string,
  env: NodeJS.ProcessEnv,
  published: ReadonlyMap<string, string>,
  folderProblems: (folder: string) => string[],
): string[] {
  const cliVersion = published.get("@tangebricks/cli");
  if (!cliVersion) throw new Error("@tangebricks/cli is not on the local registry");
  const tool = join(work, "tool");
  mkdirSync(tool, { recursive: true });
  writeFileSync(join(tool, "package.json"), `${JSON.stringify({ name: "eject-outside", version: "0.0.0", private: true }, null, 2)}\n`);
  writeFileSync(join(tool, "two-tables.json"), `${JSON.stringify(TWO_TABLE_BLUEPRINT, null, 2)}\n`);
  step("npm", ["install", `@tangebricks/cli@${cliVersion}`, "--ignore-scripts", "--no-audit", "--no-fund"], tool, env);
  const passed: string[] = [];
  for (const [input, app] of [
    ["two-tables.json", "two-tables"],
    [OUTSIDE_PRESET, OUTSIDE_PRESET],
  ] as const) {
    // Relative paths only: on Windows runNpm joins the arguments into one shell line.
    step("npx", ["--no-install", "tangebricks", "eject", input, "--out", `../${app}`], tool, env);
    const folder = join(work, app);
    const problems = ejectedDependencyProblems(folder, published);
    if (problems.length > 0) throw new Error(`the app ejected from ${input} outside the repository:\n  ${problems.join("\n  ")}`);
    step("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], folder, env);
    step("npm", ["run", "typecheck"], folder, env);
    step("npx", ["--no-install", "wrangler", "deploy", "--dry-run", "--outdir", "dist"], folder, env);
    if (!existsSync(join(folder, "dist", "index.js"))) throw new Error(`${app}: wrangler wrote no dist/index.js`);
    const after = folderProblems(folder);
    if (after.length > 0) throw new Error(`${app} after install and build:\n  ${after.join("\n  ")}`);
    passed.push(
      `${input} ejected by @tangebricks/cli@${cliVersion} installed outside the repository: installed, type-checked (strict) and built with wrangler`,
    );
  }
  return passed;
}
