// Story 4.30: create:check's judgement of each env's dry run, and the production deploy line of the quick start.
import { describe, expect, test } from "vitest";
import { quickStartCommands, startTxtProblems } from "../lib/create-check.ts";
import { envDryRunProblems, topLevelBindingNames } from "../lib/create-env-check.ts";

const config = {
  name: "shop",
  d1_databases: [{ binding: "DB" }],
  ai: { binding: "AI" },
  assets: { binding: "ASSETS" },
  env: { staging: { d1_databases: [{ database_name: "shop-staging" }] }, production: { d1_databases: [{ database_name: "shop" }] } },
};
const table = (db: string) =>
  [
    "Your Worker has access to the following bindings:",
    "Binding            Resource",
    `env.DB (${db})      D1 Database`,
    "env.AI             AI",
    "env.ASSETS         Assets",
    "--dry-run: exiting now.",
  ].join("\n");

describe("story 4.30: each env's dry run", () => {
  test("the top level's binding names", () => {
    expect(topLevelBindingNames({ ...config, send_email: [{ name: "EMAIL" }], vars: { MODE: "x" } })).toEqual(["DB", "AI", "ASSETS", "EMAIL", "MODE"]);
  });

  test("both envs listing every binding, each on its own database, pass", () => {
    expect(envDryRunProblems("staging", { status: 0, output: table("shop-staging") }, config)).toEqual([]);
    expect(envDryRunProblems("production", { status: 0, output: table("shop") }, config)).toEqual([]);
  });

  test("a missing binding, a failed run, or production on staging's database fail", () => {
    expect(envDryRunProblems("production", { status: 0, output: table("shop").replace("env.AI             AI\n", "") }, config)).toEqual([
      "wrangler deploy --dry-run --env production lists no binding AI, which the top level declares",
    ]);
    expect(envDryRunProblems("staging", { status: 1, output: "no such env" }, config)[0]).toMatch(/exited 1:\nno such env/);
    expect(envDryRunProblems("production", { status: 0, output: table("shop-staging") }, config)).toEqual([
      "wrangler deploy --dry-run --env production names staging's database shop-staging",
    ]);
    expect(envDryRunProblems("staging", { status: 0, output: table("shop") }, config)).toEqual([
      "wrangler deploy --dry-run --env staging does not name staging's database shop-staging",
    ]);
  });

  test("the quick start's production deploy line is accounted for, and start.txt may use it", () => {
    const quick = "```sh\nnpm run deploy\nnpm run deploy -- --env production   # production\nnpm run deploy -- --env prod\n```\n";
    expect(quickStartCommands(quick).map((c) => c.kind)).toEqual(["deploy", "deploy", "unknown"]);
    expect(startTxtProblems("  $ npm run deploy -- --env production\n", quick)).toEqual([]);
  });
});
