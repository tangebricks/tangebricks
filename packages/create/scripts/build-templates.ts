// Story 4.4: bakes the templates of `npm create @tangebricks` into dist/templates/ (run by `pnpm build`, after tsc).
//
// Each template is what `tangebricks eject <preset>` writes in registry mode (planEject, from this repository): the app's
// package.json names the published @tangebricks/* packages at their versions, and there is no vendor/. Nothing is written
// by hand, so a template cannot drift from eject. On top of eject's output:
// - the app's name is a placeholder (package.json, wrangler.jsonc: the Worker and its D1 database; README.md;
//   project.json's project; openapi.json's title) that
//   createApp fills in from the folder name;
// - `npm run dev` applies the migrations to the local D1, then runs `wrangler dev --local` (no remote bindings, so no
//   Cloudflare login: the Workers AI binding only exists remotely and its calls fail there); `npm run deploy` runs
//   scripts/deploy.mjs (template/scripts/deploy.mjs and deploy-env.mjs: creates the env's database once, takes a restore
//   point, migrates, sets generated secrets, deploys);
// - story 4.30: wrangler.jsonc gets env.staging and env.production, and the deploy workflow deploys staging on a push
//   and production only by hand (packages/cli/src/app-environments.ts);
// - story 4.31: `npm run upgrade` runs `npx --yes @tangebricks/cli@latest upgrade` (packages/cli/src/app-upgrade.ts);
// - the README's run and deploy steps say so, and so does AGENTS.md's `npm run dev`; eject's marker file
//   (.tangebricks-eject.json) is left out.
// Paths are stored with every leading "." of a segment spelled "_dot_" (npm never packs a .gitignore, for one), and
// dist/templates/presets.json maps each app path to its stored file.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { catalog } from "@tangebricks/assembler/catalog";
import {
  AGENTS_FILE,
  DEPLOY_WORKFLOW,
  EJECT_MARKER,
  UPGRADE_SCRIPT,
  planEject,
  stagedDeployWorkflow,
  withEnvironments,
  withMigratingDev,
  withStagedDeploy,
  withStagedReadme,
  withUpgradeScript,
} from "@tangebricks/cli";
import { APP_NAME_PLACEHOLDER, DEFAULT_PRESET, NAMED_FILES } from "../src/index.ts";
import type { PresetInfo, TemplateIndex } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, "..");
const repoRoot = resolve(packageRoot, "..", "..");

/**
 * The presets offered, default first. Only presets registry-mode eject accepts (an identity brick, every package on the
 * publish list) and that `pnpm create:check` proves (install, type-check, build, `npm run dev` answering /readyz).
 */
export const OFFERED_PRESETS: ReadonlyArray<{ name: string; description: string }> = [
  {
    name: DEFAULT_PRESET,
    description: "AI SaaS on credits: sign-in, workspaces, an LLM gateway billed in credits, plans, usage metering, API keys, audit trail",
  },
  {
    name: "b2b-workspace-app",
    description: "B2B workspace app: sign-in, workspaces, roles, API keys, audit trail, feature flags, in-app notifications, outbound webhooks",
  },
];

/**
 * Story 1.34: every offered template is agent-operable from day one. An outside agent reaches the app's MCP server (/mcp)
 * with an API key (public-api-keys), and each of its tool calls lands in the audit log (audit-trail).
 */
export const AGENT_ACCESS_BRICKS = ["public-api-keys", "audit-trail"] as const;

/** Problems when a preset's blueprint lacks a brick an agent needs (`AGENT_ACCESS_BRICKS`); empty when it is agent-operable. */
export function agentAccessBrickProblems(preset: string, blueprint: unknown): string[] {
  const bricks = ((blueprint as { bricks?: unknown[] } | null)?.bricks ?? []).map((b) =>
    typeof b === "string" ? b : b && typeof b === "object" ? (b as { id?: unknown }).id : undefined,
  );
  return AGENT_ACCESS_BRICKS.filter((id) => !bricks.includes(id)).map(
    (id) =>
      `${preset}: the template is not agent-operable: its blueprint does not enable ${id} (every offered template needs ${AGENT_ACCESS_BRICKS.join(" and ")})`,
  );
}

const DEPLOY_SCRIPT = "scripts/deploy.mjs";
/** The deploy script and the library beside it (story 4.30), baked into every template from template/scripts/. */
export const DEPLOY_FILES = [DEPLOY_SCRIPT, "scripts/deploy-env.mjs"] as const;
const ESCAPED_DOT = "_dot_";

/** A stored path: each segment's leading "." spelled "_dot_". */
export function storedPath(path: string): string {
  return path
    .split("/")
    .map((segment) => {
      if (segment.startsWith(ESCAPED_DOT)) throw new Error(`${path}: a segment already starts with ${ESCAPED_DOT}`);
      return segment.startsWith(".") ? `${ESCAPED_DOT}${segment.slice(1)}` : segment;
    })
    .join("/");
}

/** Replaces exactly one occurrence of `from`, or throws naming the file (eject's output changed shape). */
function replaceOnce(file: string, text: string, from: string | RegExp, to: string): string {
  const count = typeof from === "string" ? text.split(from).length - 1 : (text.match(new RegExp(from.source, `${from.flags.replace("g", "")}g`)) ?? []).length;
  if (count !== 1) throw new Error(`${file}: expected one ${String(from)}, found ${count}; eject's output changed, update build-templates.ts`);
  return text.replace(from, to);
}

/** The generated and required secrets .dev.vars.example names (`# <brick>: required; generate one ...` / `required`). */
export function secretsOf(example: string): { generated: string[]; required: string[] } {
  const generated: string[] = [];
  const required: string[] = [];
  const lines = example.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const m = /^([A-Z][A-Z0-9_]*)=$/.exec(lines[i]!);
    if (!m) continue;
    const note = lines[i - 1] ?? "";
    if (/:\s*required; generate one/.test(note)) generated.push(m[1]!);
    else if (/:\s*required\s*$/.test(note)) required.push(m[1]!);
  }
  return { generated, required };
}

const README_RUN = (binding: string) =>
  [
    "## Run locally",
    "",
    "```sh",
    "npm install      # npm create already ran it, unless you passed --no-install",
    "npm run dev      # applies the migrations to a local D1, then starts wrangler dev --local on http://localhost:8787",
    "```",
    "",
    "`npm run dev` needs no Cloudflare login: it runs with remote bindings off. Workers AI has no local version, so if the",
    "app has an AI binding its AI calls fail there; to try them, `npx wrangler login` and run `npx wrangler dev` (the",
    "AI calls then run on your account and are billed to it).",
    "",
    "`.dev.vars` holds the local secrets: `npm create` gave each secret the app generates for itself a random value.",
    "`.dev.vars.example` lists every setting the app reads.",
    "",
    "## Deploy",
    "",
    "The app has two environments in `wrangler.jsonc`, each with its own Worker, D1 database and secrets: staging",
    `(\`${APP_NAME_PLACEHOLDER}-staging\`) and production (\`${APP_NAME_PLACEHOLDER}\`). Deploy to staging, check it, then production:`,
    "",
    "```sh",
    "npx wrangler login                   # once: the app deploys to the Cloudflare account wrangler is logged in to",
    "npm run deploy                       # staging",
    "npm run deploy -- --env production   # production: only when you name it",
    "```",
    "",
    "If your login reaches several Cloudflare accounts, set `CLOUDFLARE_ACCOUNT_ID` to the one to deploy to first.",
    "",
    `\`npm run deploy\` (\`${DEPLOY_SCRIPT}\`) refuses a staging that shares production's database or Worker. On an env's`,
    "first deploy it creates that env's D1 database (or finds the one named there) and writes its id into that env's",
    "block of `wrangler.jsonc`. Before it migrates a database that already existed, it takes a D1 Time Travel bookmark",
    "and prints it with the command that restores the database to it; if it cannot, it stops. Then it applies the",
    `migrations (\`wrangler d1 migrations apply ${binding} --remote --env <env>\`), gives each secret the app generates for`,
    "itself a new random value when that env's Worker does not have it yet (never the one in `.dev.vars`), and runs",
    "`wrangler deploy --env <env>`. Set any other secret with `npx wrangler secret put <NAME> --env <env>`. Commit",
    "`wrangler.jsonc` after each env's first deploy: it now names the database. Its top level is for `npm run dev` only.",
    "",
    "To go back, run the printed restore command with the code reverted in git (a restore overwrites the database in",
    "place): https://github.com/tangebricks/tangebricks/blob/main/docs/how-changes-go-live.md#going-back",
    "",
  ].join("\n");

/** One template's files (app path -> text) and what presets.json says about it. */
export function bakeTemplate(
  preset: { name: string; description: string },
  deployScripts: Readonly<Record<string, string>>,
  date: string,
): { files: Record<string, string>; info: Omit<PresetInfo, "files"> } {
  const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", `${preset.name}.blueprint.json`), "utf8")) as unknown;
  const notAgentOperable = agentAccessBrickProblems(preset.name, blueprint);
  if (notAgentOperable.length > 0) throw new Error(notAgentOperable.join("\n"));
  const plan = planEject({ blueprint, catalog, repoRoot, date, mode: "registry", lockfile: true });
  if (!plan.ok) throw new Error(`eject of ${preset.name} (registry mode) refused:\n  ${plan.errors.join("\n  ")}`);
  const project = plan.project;
  const files: Record<string, string> = { ...plan.files };
  delete files[EJECT_MARKER];
  if (Object.keys(files).some((p) => p.startsWith("vendor/"))) throw new Error(`${preset.name}: the registry-mode eject wrote vendor/`);
  if (!files["mcp-tools.json"]) throw new Error(`${preset.name}: the template is not agent-operable: the app mounts no /mcp (no mcp-tools.json)`);

  // wrangler.jsonc: the Worker and its database take the app's name; the deploy fills in the database id.
  let wrangler = files["wrangler.jsonc"]!;
  wrangler = replaceOnce("wrangler.jsonc", wrangler, `"name": "${project}"`, `"name": "${APP_NAME_PLACEHOLDER}"`);
  wrangler = replaceOnce("wrangler.jsonc", wrangler, `"database_name": "${project}"`, `"database_name": "${APP_NAME_PLACEHOLDER}"`);
  wrangler = replaceOnce(
    "wrangler.jsonc",
    wrangler,
    /^\/\/ Set database_id to .*$/m,
    "// npm run deploy deploys env.staging, npm run deploy -- --env production env.production; the top level is for npm run dev.\n" +
      "// Each env's database_id is filled in by its first npm run deploy (it creates the D1 database, or finds it by name).",
  );
  // Story 4.30: staging and production, each with its own database.
  wrangler = withEnvironments(wrangler, APP_NAME_PLACEHOLDER);
  files["wrangler.jsonc"] = wrangler;
  const config = JSON.parse(wrangler.replace(/^\s*\/\/.*$/gm, "")) as { d1_databases?: Array<{ binding?: string }> };
  const binding = config.d1_databases?.[0]?.binding;
  if (!binding) throw new Error(`${preset.name}: wrangler.jsonc declares no D1 binding`);

  // package.json: the app's name, and dev/deploy that do what a first run needs.
  const pkg = JSON.parse(files["package.json"]!) as { name: string; scripts: Record<string, string>; dependencies: Record<string, string> };
  pkg.name = APP_NAME_PLACEHOLDER;
  pkg.scripts = {
    ...pkg.scripts,
    dev: `wrangler d1 migrations apply ${binding} --local && wrangler dev --local`,
    deploy: `node ${DEPLOY_SCRIPT}`,
    upgrade: UPGRADE_SCRIPT,
  };
  files["package.json"] = `${JSON.stringify(pkg, null, 2)}\n`;
  // Story 4.25: the agent's guide says what this dev does (it applies the local migrations first).
  // Story 4.30: and that `npm run deploy` deploys staging; the workflow deploys staging on a push, production by hand.
  // Story 4.31: and that `npm run upgrade` takes newer releases.
  files[AGENTS_FILE] = withUpgradeScript(withStagedDeploy(withMigratingDev(files[AGENTS_FILE] ?? "")));
  if (!files[DEPLOY_WORKFLOW]) throw new Error(`${preset.name}: eject wrote no ${DEPLOY_WORKFLOW}`);
  files[DEPLOY_WORKFLOW] = stagedDeployWorkflow();
  const packages = Object.fromEntries(Object.entries(pkg.dependencies).filter(([name]) => name.startsWith("@tangebricks/")));
  for (const [name, version] of Object.entries(packages))
    if (plan.registry[name] !== version) throw new Error(`${preset.name}: ${name} is not at its published version`);

  // README.md: the run and deploy steps of an app made by npm create.
  let readme = files["README.md"]!;
  const start = readme.indexOf("## Install\n");
  const end = readme.indexOf("`npm run build` bundles");
  if (start === -1 || end === -1 || end < start)
    throw new Error("README.md: the Install ... Deploy sections moved; eject's output changed, update build-templates.ts");
  readme = `${readme.slice(0, start)}${README_RUN(binding)}\n${readme.slice(end)}`;
  readme = readme.split(project).join(APP_NAME_PLACEHOLDER);
  files["README.md"] = withStagedReadme(readme);

  // project.json (eject's record of what was assembled; nothing reads it) and the API description carry the app's name too.
  files["project.json"] = replaceOnce("project.json", files["project.json"]!, `"project": "${project}"`, `"project": "${APP_NAME_PLACEHOLDER}"`);
  files["openapi.json"] = replaceOnce("openapi.json", files["openapi.json"]!, `"title": "${project}"`, `"title": "${APP_NAME_PLACEHOLDER}"`);

  for (const path of DEPLOY_FILES) {
    if (files[path]) throw new Error(`${preset.name}: eject already writes ${path}`);
    const script = deployScripts[path];
    if (!script) throw new Error(`no ${path} to bake`);
    files[path] = script;
  }
  for (const named of NAMED_FILES) if (!files[named]?.includes(APP_NAME_PLACEHOLDER)) throw new Error(`${preset.name}: ${named} has no name placeholder`);

  const { generated, required } = secretsOf(files[".dev.vars.example"] ?? "");
  if (!(files[".gitignore"] ?? "").split(/\r?\n/).includes(".dev.vars")) throw new Error(`${preset.name}: .gitignore does not list .dev.vars`);
  return {
    files,
    info: { name: preset.name, description: preset.description, generatedSecrets: generated, requiredSecrets: required, packages },
  };
}

function main(): void {
  const out = join(packageRoot, "dist", "templates");
  const deployScripts = Object.fromEntries(DEPLOY_FILES.map((path) => [path, readFileSync(join(packageRoot, "template", path), "utf8")]));
  // The date eject writes in the headers: the build's day, or SOURCE_DATE_EPOCH's for a reproducible build.
  const epoch = Number(process.env.SOURCE_DATE_EPOCH);
  const date = (Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * 1000) : new Date()).toISOString().slice(0, 10);
  const index: TemplateIndex = { presets: [] };
  for (const preset of OFFERED_PRESETS) {
    const { files, info } = bakeTemplate(preset, deployScripts, date);
    const stored: Record<string, string> = {};
    for (const [path, text] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const rel = `${preset.name}/${storedPath(path)}`;
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      writeFileSync(join(out, rel), text);
      stored[path] = rel;
    }
    index.presets.push({ ...info, files: stored });
    console.log(`template ${preset.name}: ${Object.keys(stored).length} files, ${Object.keys(info.packages).length} @tangebricks packages`);
  }
  writeFileSync(join(out, "presets.json"), `${JSON.stringify(index, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
