// Story 4.30: create:check's look at a created app's two environments, with no Cloudflare login. For each env,
// `npx wrangler deploy --dry-run --env <env>` must succeed and list every binding the top level declares (wrangler does
// not inherit bindings into an env, so a binding left out of an env would be missing there), and only staging's dry run
// may name staging's database.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The envs a created app deploys to, in the order create:check dry-runs them. */
export const APP_ENVS = ["staging", "production"] as const;

interface WranglerTop {
  name?: string;
  d1_databases?: Array<{ binding?: string }>;
  ai?: { binding?: string };
  assets?: { binding?: string };
  send_email?: Array<{ name?: string }>;
  browser?: { binding?: string };
  images?: { binding?: string };
  version_metadata?: { binding?: string };
  vars?: Record<string, unknown>;
  env?: Record<string, { d1_databases?: Array<{ database_name?: string }> }>;
}

/** wrangler.jsonc of the app in `folder` (whole-line comments only). */
export function readAppWrangler(folder: string): WranglerTop {
  return JSON.parse(readFileSync(join(folder, "wrangler.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, "")) as WranglerTop;
}

/** The binding names the top level of a wrangler.jsonc declares. */
export function topLevelBindingNames(config: WranglerTop): string[] {
  return [
    ...(config.d1_databases ?? []).map((d) => d.binding),
    config.ai?.binding,
    config.assets?.binding,
    ...(config.send_email ?? []).map((e) => e.name),
    config.browser?.binding,
    config.images?.binding,
    config.version_metadata?.binding,
    ...Object.keys(config.vars ?? {}),
  ].filter((name): name is string => typeof name === "string" && name !== "");
}

/** Problems with one env's `wrangler deploy --dry-run --env <env>` run, judged against the app's wrangler.jsonc. */
export function envDryRunProblems(env: string, run: { status: number | null; output: string }, config: WranglerTop): string[] {
  const where = `wrangler deploy --dry-run --env ${env}`;
  if (run.status !== 0) return [`${where} exited ${run.status}:\n${run.output.trim().split("\n").slice(-20).join("\n")}`];
  const problems: string[] = [];
  for (const name of topLevelBindingNames(config))
    if (!new RegExp(`\\b${name}\\b`).test(run.output)) problems.push(`${where} lists no binding ${name}, which the top level declares`);
  const staging = config.env?.staging?.d1_databases?.[0]?.database_name;
  if (staging && env !== "staging" && run.output.includes(staging)) problems.push(`${where} names staging's database ${staging}`);
  if (staging && env === "staging" && !run.output.includes(staging)) problems.push(`${where} does not name staging's database ${staging}`);
  return problems;
}
