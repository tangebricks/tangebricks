// Story 4.30: the environments of an app made with `npm create` (app-environments.ts), and that plain eject's output
// does not get them.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { DEPLOY_WORKFLOW, planEject } from "../src/index.ts";
import { environmentBlocks, stagedDeployWorkflow, withEnvironments, withStagedDeploy, withStagedReadme } from "../src/app-environments.ts";
import { AGENTS_FILE } from "../src/agents-md.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const parse = (text: string) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, any>;
const d1 = { binding: "DB", database_name: "app", database_id: "REPLACE_AT_DEPLOY", migrations_dir: "migrations", migrations_table: "d1_migrations" };
const top = (extra: Record<string, unknown> = {}) => ({ name: "app", main: "src/index.ts", compatibility_date: "2026-10-01", d1_databases: [d1], ...extra });
const text = (config: Record<string, unknown>) => `// a header comment\n${JSON.stringify(config, null, 2)}\n`;

describe("story 4.30: wrangler.jsonc gets staging and production", () => {
  test("each env repeats every binding, with its own database; the top level is unchanged", () => {
    const config = top({
      ai: { binding: "AI" },
      send_email: [{ name: "EMAIL" }],
      vars: { A: "1" },
      observability: { enabled: true },
      triggers: { crons: ["* * * * *"] },
    });
    const out = withEnvironments(text(config), "app");
    expect(out.startsWith("// a header comment\n")).toBe(true);
    const parsed = parse(out);
    const { env, ...rest } = parsed;
    expect(rest).toEqual(config);
    expect(Object.keys(env)).toEqual(["staging", "production"]);
    for (const name of ["staging", "production"]) {
      expect(env[name].ai).toEqual({ binding: "AI" });
      expect(env[name].send_email).toEqual([{ name: "EMAIL" }]);
      expect(env[name].vars).toEqual({ A: "1" });
      // Inheritable keys stay at the top level only.
      expect(env[name].observability).toBeUndefined();
      expect(env[name].triggers).toBeUndefined();
    }
    expect(env.staging.name).toBe("app-staging");
    expect(env.production.name).toBe("app");
    expect(env.staging.d1_databases).toEqual([{ ...d1, database_name: "app-staging" }]);
    expect(env.production.d1_databases).toEqual([d1]);
  });

  test("a key the module does not know fails the build instead of being left out of an env", () => {
    for (const key of ["kv_namespaces", "r2_buckets", "queues", "services", "durable_objects", "hyperdrive", "some_future_binding"])
      expect(() => withEnvironments(text(top({ [key]: [{ binding: "X" }] })), "app"), key).toThrow(new RegExp(`${key} is a key the environments do not know`));
  });

  test("it needs exactly one D1 database named after the app, and no env blocks yet", () => {
    expect(() => environmentBlocks(top({ d1_databases: [d1, { ...d1, binding: "DB2" }] }), "app")).toThrow(/exactly one D1 database/);
    expect(() => environmentBlocks(top({ d1_databases: [] }), "app")).toThrow(/exactly one D1 database/);
    expect(() => environmentBlocks(top({ d1_databases: [{ ...d1, database_name: "other" }] }), "app")).toThrow(/names the database other/);
    expect(() => environmentBlocks(top({ env: {} }), "app")).toThrow(/already has env blocks/);
    expect(() => environmentBlocks(top(), "other")).toThrow(/names the Worker app, not other/);
  });
});

describe("story 4.30: the created app's deploy workflow", () => {
  const workflow = stagedDeployWorkflow();
  const steps = workflow.split("\n      - name: ").slice(1);

  test("a push to main deploys staging; production only from a manual run that chooses it", () => {
    expect(workflow).toMatch(/on:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:\n {4}inputs:\n {6}environment:/);
    expect(workflow).toContain("        options: [staging, production]\n        default: staging");
    expect(workflow).toContain("DEPLOY_ENV: ${{ github.event_name == 'workflow_dispatch' && inputs.environment || 'staging' }}");
    expect(workflow).toContain("if: github.ref == 'refs/heads/main'");
    // One queue per env: a push never cancels a production run waiting in the queue.
    expect(workflow).toContain("group: deploy-${{ github.event_name == 'workflow_dispatch' && inputs.environment || 'staging' }}");
    expect(workflow.match(/production/g)?.length).toBeGreaterThan(0);
    // The env goes to the deploy script through the environment, never pasted into the shell line.
    expect(workflow).toContain('run: npm run deploy -- --ci --env "$DEPLOY_ENV"');
    expect(workflow).not.toMatch(/run:.*\$\{\{/);
  });

  test("Test runs before any step with the secrets; no step creates a database or edits wrangler.jsonc", () => {
    const names = steps.map((s) => s.split("\n")[0]);
    expect(names).toEqual(["Check out", "Set up Node.js", "Install", "Type-check", "Build", "Test", "Deploy"]);
    const withSecrets = steps.map((s, i) => (s.includes("${{ secrets.") ? i : -1)).filter((i) => i >= 0);
    expect(withSecrets).toEqual([names.indexOf("Deploy")]);
    expect(names.indexOf("Test")).toBeLessThan(withSecrets[0]!);
    expect(workflow).not.toMatch(/d1 create|sed |> *wrangler\.jsonc|wrangler deploy/);
    // --ci makes the deploy script refuse a database id still REPLACE_AT_DEPLOY, without creating one.
    expect(workflow).toContain("--ci");
  });
});

describe("story 4.30: AGENTS.md and plain eject", () => {
  const plan = planEject({
    blueprint: JSON.parse(readFileSync(join(repoRoot, "presets", "reference-ai-saas.blueprint.json"), "utf8")),
    catalog,
    repoRoot,
    date: "2026-12-21",
    mode: "registry",
    lockfile: true,
  });
  if (!plan.ok) throw new Error(plan.errors.join("\n"));

  test("the created app's guide says npm run deploy deploys staging, and production needs --env production", () => {
    const guide = withStagedDeploy(plan.files[AGENTS_FILE]!);
    expect(guide).toContain("`npm run deploy`: deploys to staging");
    expect(guide).toContain("`npm run deploy -- --env production` deploys production: only when the user names production");
    expect(guide).toContain("Pushing to main deploys staging too");
    expect(() => withStagedDeploy("no such lines")).toThrow(/no npm run deploy line/);
  });

  test("the created app's README describes the staged workflow and how to hand over an env's database", () => {
    const readme = withStagedReadme(plan.files["README.md"]!);
    expect(readme).toContain("deploys staging on every push to main, and production only when you run it by hand");
    expect(readme).toContain("set the top level's\n`database_name` and `database_id` to that env's database");
    expect(readme).not.toContain("adopt-database -- --remote --check --database");
    expect(readme).not.toContain("deploys on every push to main (below)");
    expect(() => withStagedReadme("# x\n")).toThrow(/eject's output changed/);
  });

  test("plain eject output has no environments: one wrangler config, eject's own workflow", () => {
    expect(parse(plan.files["wrangler.jsonc"]!).env).toBeUndefined();
    expect(plan.files[DEPLOY_WORKFLOW]).toContain("run: npx wrangler deploy\n");
    expect(plan.files[DEPLOY_WORKFLOW]).not.toContain("--env");
    expect(plan.files[AGENTS_FILE]).not.toContain("deploys to staging");
  });
});
