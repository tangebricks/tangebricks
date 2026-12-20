// Story 4.30: the two environments of an app made with `npm create` (packages/create/scripts/build-templates.ts calls
// this). Plain `tangebricks eject` output and the assembler do not change: only the created app's files are rewritten.
//
// - wrangler.jsonc gets `env.staging` (Worker and D1 database `<app>-staging`) and `env.production` (`<app>`, the Worker
//   and database a single-environment app deployed to). Wrangler does not inherit bindings into an env, so every
//   non-inheritable key of the top level is repeated in each env; the D1 database gets each env's own. A key this module
//   does not know fails the build instead of being left out of an env. The top level stays for `npm run dev`.
// - The deploy workflow deploys staging on a push to main and production only from a manual run that chooses it, through
//   the app's own deploy script (guard, hand-over check, Time Travel bookmark, migrations, deploy).
// - AGENTS.md says `npm run deploy` deploys staging and production needs `--env production`.
import { WORKFLOW_ACTIONS, WORKFLOW_NODE, WORKFLOW_SECRETS } from "./ejected-files.ts";

/** What staging's Worker and database add to the app's name (`<app>-staging`). */
const STAGING_SUFFIX = "-staging";
/** The database id an env carries until its first `npm run deploy` (the deploy script's DATABASE_ID_PLACEHOLDER). */
const DATABASE_ID_PLACEHOLDER = "REPLACE_AT_DEPLOY";

/**
 * Top-level keys an env inherits, or that only the top level has: left where they are. From Cloudflare's configuration
 * page (developers.cloudflare.com/workers/wrangler/configuration, inheritable keys, read 2026-12-21).
 */
const INHERITED = new Set([
  "$schema",
  "name",
  "main",
  "compatibility_date",
  "compatibility_flags",
  "account_id",
  "workers_dev",
  "preview_urls",
  "route",
  "routes",
  "tsconfig",
  "rules",
  "build",
  "no_bundle",
  "minify",
  "keep_names",
  "observability",
  "logpush",
  "limits",
  "placement",
  "triggers",
  "upload_source_maps",
  "find_additional_modules",
  "preserve_file_names",
  "base_dir",
  "migrations",
  "keep_vars",
  "send_metrics",
  "dev",
]);
/** Non-inheritable keys that hold no data of their own: each env gets the same value. */
const COPIED = new Set(["vars", "define", "ai", "send_email", "browser", "images", "version_metadata", "assets"]);

interface D1Entry {
  binding?: string;
  database_name?: string;
  database_id?: string;
  [key: string]: unknown;
}

const parse = (text: string) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;

/** The env blocks for a wrangler.jsonc whose Worker and D1 database are both named `app`; throws on a key it does not know. */
export function environmentBlocks(config: Record<string, unknown>, app: string): Record<string, Record<string, unknown>> {
  if (config.env !== undefined) throw new Error("wrangler.jsonc already has env blocks");
  if (config.name !== app) throw new Error(`wrangler.jsonc names the Worker ${String(config.name)}, not ${app}`);
  const unknown = Object.keys(config).filter((key) => !INHERITED.has(key) && !COPIED.has(key) && key !== "d1_databases");
  if (unknown.length > 0)
    throw new Error(
      `wrangler.jsonc: ${unknown.join(", ")} ${unknown.length === 1 ? "is a key" : "are keys"} the environments do not know. ` +
        "Wrangler does not inherit bindings into an env, and each env needs its own storage: teach packages/cli/src/app-environments.ts " +
        "whether to copy it or give each env its own, rather than leave it out of staging and production.",
    );
  const databases = config.d1_databases as D1Entry[] | undefined;
  if (!Array.isArray(databases) || databases.length !== 1 || !databases[0]?.binding)
    throw new Error("wrangler.jsonc: the environments need exactly one D1 database (d1_databases with one entry and a binding)");
  if (databases[0].database_name !== app) throw new Error(`wrangler.jsonc names the database ${String(databases[0].database_name)}, not ${app}`);
  const block = (name: string): Record<string, unknown> => {
    const out: Record<string, unknown> = { name };
    for (const [key, value] of Object.entries(config)) {
      if (COPIED.has(key)) out[key] = structuredClone(value);
      if (key === "d1_databases") out[key] = [{ ...databases[0], database_name: name, database_id: DATABASE_ID_PLACEHOLDER }];
    }
    return out;
  };
  return { staging: block(`${app}${STAGING_SUFFIX}`), production: block(app) };
}

/** wrangler.jsonc with the two env blocks appended after the top level's keys (its text, comments included, unchanged). */
export function withEnvironments(wrangler: string, app: string): string {
  const env = environmentBlocks(parse(wrangler), app);
  const end = wrangler.lastIndexOf("}");
  if (end === -1) throw new Error("wrangler.jsonc has no closing brace");
  const body = JSON.stringify({ env }, null, 2).slice(2, -2); // `  "env": {...}`, indented as a top-level key
  const out = `${wrangler.slice(0, end).trimEnd()},\n${body}\n}\n`;
  // The top level is untouched: only the env key was added.
  const before = parse(wrangler);
  const after = parse(out);
  delete after.env;
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error("wrangler.jsonc: adding the env blocks changed the top level");
  return out;
}

const DEPLOY_LINE = "- `npm run deploy`: deploys the app to Cloudflare. Ask the user first (rule 1).";
const STAGED_DEPLOY_LINE =
  "- `npm run deploy`: deploys to staging (the `-staging` Worker, with its own database). `npm run deploy -- --env production` " +
  "deploys production: only when the user names production for that deploy. Ask the user first (rule 1). Before it migrates " +
  "a database it prints a restore bookmark and the command that restores it: show both to the user.";
const PUSH_LINE = "   Pushing to main deploys too, once";
const STAGED_PUSH_LINE = "   Pushing to main deploys staging too, once";

/** The created app's AGENTS.md: `npm run deploy` deploys staging. Throws when the guide does not have the lines it rewrites. */
export function withStagedDeploy(guide: string): string {
  if (guide.split(DEPLOY_LINE).length !== 2) throw new Error("AGENTS.md: no npm run deploy line to rewrite");
  if (guide.split(PUSH_LINE).length !== 2) throw new Error("AGENTS.md: no push-to-main line to rewrite");
  return guide.replace(DEPLOY_LINE, STAGED_DEPLOY_LINE).replace(PUSH_LINE, STAGED_PUSH_LINE);
}

const README_WORKFLOW_LINE = "a GitHub Actions workflow that deploys on every push to main (below).";
const README_HANDOVER = "## Take over the database of an app deployed with Tangebricks\n";
const README_ACTIONS = "## Deploy from GitHub Actions\n";
const README_AFTER_ACTIONS = "The migrations are applied before the new code is deployed";

/**
 * The created app's README: eject's GitHub Actions section and its "What is here" line describe the staged workflow, and
 * the hand-over section says how to reach an env's database (adopt-database reads the top level of wrangler.jsonc).
 * Throws when the README does not have the parts it rewrites.
 */
export function withStagedReadme(readme: string): string {
  for (const part of [README_WORKFLOW_LINE, README_HANDOVER, README_ACTIONS, README_AFTER_ACTIONS])
    if (readme.split(part).length !== 2) throw new Error(`README.md: expected one "${part.trim()}"; eject's output changed`);
  const start = readme.indexOf(README_ACTIONS);
  const end = readme.indexOf(README_AFTER_ACTIONS);
  if (end < start) throw new Error("README.md: the GitHub Actions section moved; eject's output changed");
  const actions = [
    README_ACTIONS,
    "`.github/workflows/deploy.yml` deploys staging on every push to main, and production only when you run it by hand",
    "from the Actions tab (Run workflow, on main) and choose `production`. It installs with `npm ci --ignore-scripts`,",
    "type-checks, builds and runs the tests (`npm test`) without the Cloudflare secrets, then runs",
    "`npm run deploy -- --ci --env <env>`: the guard, the hand-over check, a restore point (printed in the log), the",
    "migrations and the deploy. It never creates a database or edits `wrangler.jsonc`, and stops while the env's",
    "`database_id` is still `REPLACE_AT_DEPLOY`: deploy each env once from your machine first and commit `wrangler.jsonc`.",
    "Add two repository secrets: `CLOUDFLARE_API_TOKEN` (a scoped API token that can edit Workers scripts and D1) and",
    "`CLOUDFLARE_ACCOUNT_ID`. Only the deploy step sees them. The actions are pinned to release commits.",
    "",
    "",
  ].join("\n");
  const handover = [
    README_HANDOVER,
    "In this app `npm run deploy` runs the hand-over check on the env it deploys and stops while one is due.",
    "`npm run adopt-database` works on the top level of `wrangler.jsonc`: for the hand-over, set the top level's",
    "`database_name` and `database_id` to that env's database, run the commands below, then put the top level back",
    "(`database_id` `REPLACE_AT_DEPLOY`, for `npm run dev`).",
    "",
  ].join("\n");
  return `${readme.slice(0, start)}${actions}${readme.slice(end)}`
    .replace(README_WORKFLOW_LINE, "a GitHub Actions workflow that deploys staging on every push to main, production by hand (below).")
    .replace(README_HANDOVER, handover);
}

/** The env a workflow run deploys: the one a manual run chose, else staging. */
const CHOSEN_ENV = "${{ github.event_name == 'workflow_dispatch' && inputs.environment || 'staging' }}";

/** The created app's .github/workflows/deploy.yml: staging on push to main, production only from a manual run choosing it. */
export function stagedDeployWorkflow(): string {
  const secrets = WORKFLOW_SECRETS.map((name) => `          ${name}: \${{ secrets.${name} }}`);
  return [
    "# Deploys this app to Cloudflare: staging (env.staging in wrangler.jsonc) on every push to main, and production only",
    "# when run by hand from the Actions tab (Run workflow, on main, environment: production).",
    "#",
    "# Before the first run:",
    "# - run `npm run deploy` (staging) and, when you want production, `npm run deploy -- --env production` once from your",
    "#   machine, and commit wrangler.jsonc: that creates each env's D1 database and writes its id. This workflow never",
    "#   creates a database or edits wrangler.jsonc: it stops while the chosen env's database_id is still REPLACE_AT_DEPLOY;",
    "# - add two repository secrets (Settings > Secrets and variables > Actions): CLOUDFLARE_API_TOKEN, a scoped API token",
    "#   that can edit Workers scripts and D1 on your account, and CLOUDFLARE_ACCOUNT_ID.",
    "#",
    "# The deploy step runs `npm run deploy -- --ci --env <env>` (scripts/deploy.mjs): it refuses a staging that shares",
    "# production's database or Worker, checks that no database hand-over is due, prints a Time Travel bookmark of the",
    "# env's database with the command that restores it, applies the migrations, then deploys. The migrations are applied",
    "# BEFORE the new code is deployed, so for a moment the old code runs on the new schema. Write migrations that only add",
    "# (new tables, new nullable columns); remove or rename in a later release, once no deployed code uses the old shape.",
    "#",
    "# Only the deploy step sees the Cloudflare secrets; installing, building and testing run without them.",
    "name: Deploy",
    "",
    "on:",
    "  push:",
    "    branches: [main]",
    "  workflow_dispatch:",
    "    inputs:",
    "      environment:",
    "        description: Where to deploy (production only when chosen here)",
    "        type: choice",
    "        options: [staging, production]",
    "        default: staging",
    "",
    "permissions:",
    "  contents: read",
    "",
    // One queue per env: GitHub keeps one pending run per group, so a push (staging) never cancels a queued production run.
    "concurrency:",
    `  group: deploy-${CHOSEN_ENV}`,
    "  cancel-in-progress: false",
    "",
    "jobs:",
    "  deploy:",
    "    # Deploys only from main, whether pushed or run by hand.",
    "    if: github.ref == 'refs/heads/main'",
    "    runs-on: ubuntu-latest",
    "    env:",
    `      DEPLOY_ENV: ${CHOSEN_ENV}`,
    "    steps:",
    "      - name: Check out",
    `        uses: ${WORKFLOW_ACTIONS.checkout.uses} # ${WORKFLOW_ACTIONS.checkout.version}`,
    "      - name: Set up Node.js",
    `        uses: ${WORKFLOW_ACTIONS.setupNode.uses} # ${WORKFLOW_ACTIONS.setupNode.version}`,
    "        with:",
    `          node-version: "${WORKFLOW_NODE}"`,
    "          cache: npm",
    "      - name: Install",
    "        run: npm ci --ignore-scripts",
    "      - name: Type-check",
    "        run: npm run typecheck",
    "      - name: Build",
    "        run: npm run build",
    "      # Story 4.26: a failing test stops the deploy. Runs locally in the Workers runtime, without the Cloudflare secrets.",
    "      - name: Test",
    "        run: npm test",
    "      - name: Deploy",
    '        run: npm run deploy -- --ci --env "$DEPLOY_ENV"',
    "        env:",
    ...secrets,
    "",
  ].join("\n");
}
