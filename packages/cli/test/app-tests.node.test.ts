// Story 4.26: the tests eject writes into every app (and so every npm create template).
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { planEject } from "../src/index.ts";
import { parseLockImporters } from "../src/lockfile.ts";
import {
  EXAMPLE_TEST,
  TEST_ENV_TYPES,
  TEST_HELPERS,
  TEST_SCRIPT,
  TEST_SETUP,
  VITEST_CONFIG,
  VITEST_PLUGIN,
  VITEST_PLUGIN_VERSION,
  VITEST_VERSION,
  appTestFiles,
  exampleTable,
  requiredSecrets,
} from "../src/app-tests.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DATE = "2026-12-20";
/** The presets `npm create @tangebricks` offers (packages/create/scripts/build-templates.ts OFFERED_PRESETS). */
const OFFERED = ["reference-ai-saas", "b2b-workspace-app"];
const TEST_FILES = [VITEST_CONFIG, TEST_SETUP, TEST_ENV_TYPES, TEST_HELPERS, EXAMPLE_TEST];

const blueprintOf = (preset: string) => JSON.parse(readFileSync(join(repoRoot, "presets", `${preset}.blueprint.json`), "utf8")) as unknown;

function eject(blueprint: unknown, mode: "registry" | "vendor", allowStubIdentity = false) {
  const plan = planEject({ blueprint, catalog, repoRoot, date: DATE, mode, allowStubIdentity });
  if (!plan.ok) throw new Error(plan.errors.join("\n"));
  return plan.files;
}

type Pkg = { scripts: Record<string, string>; devDependencies: Record<string, string> };

describe("story 4.26: the tests in an ejected app", () => {
  test("vitest and the Workers pool are pinned at exactly the versions the repository's own tests run", () => {
    const root = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { devDependencies: Record<string, string> };
    expect(root.devDependencies.vitest).toBe(VITEST_VERSION);
    expect(root.devDependencies[VITEST_PLUGIN]).toBe(VITEST_PLUGIN_VERSION);
    const locked = parseLockImporters(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8")).get(".")!;
    expect(locked.get("vitest")).toBe(VITEST_VERSION);
    expect(locked.get(VITEST_PLUGIN)).toBe(VITEST_PLUGIN_VERSION);
  });

  const cases = [...OFFERED.map((preset) => [preset, "registry"] as const), ["reference-ai-saas", "vendor"] as const];
  test.each(cases)("%s (%s): the test script, the pinned devDependencies, the config and the full example test", (preset, mode) => {
    const files = eject(blueprintOf(preset), mode);
    for (const path of TEST_FILES) expect(files[path], path).toBeDefined();
    const pkg = JSON.parse(files["package.json"]!) as Pkg;
    expect(pkg.scripts.test).toBe(TEST_SCRIPT);
    expect(pkg.devDependencies.vitest).toBe(VITEST_VERSION);
    expect(pkg.devDependencies[VITEST_PLUGIN]).toBe(VITEST_PLUGIN_VERSION);
    expect(pkg.devDependencies["@types/node"]).toMatch(/^\d+\.\d+\.\d+$/);

    // The config: the app's wrangler.jsonc, nothing remote, the migrations read for the setup file, no .dev.vars value.
    const config = files[VITEST_CONFIG]!;
    expect(config).toContain('wrangler: { configPath: "./wrangler.jsonc" }');
    expect(config).toContain("remoteBindings: false");
    expect(config).toContain('TEST_MIGRATIONS: await readD1Migrations("./migrations")');
    expect(config).toContain(`setupFiles: ["./${TEST_SETUP}"]`);
    expect(config).toContain("...blank,");
    // wrangler.jsonc's own vars win over the blanking (the deployed app has them), and the tests' fakes win over both.
    expect(config.indexOf("...vars,")).toBeGreaterThan(config.indexOf("...blank,"));
    expect(config).toContain('JSON.parse(readFileSync("wrangler.jsonc", "utf8")');
    expect(config.indexOf("POC_ACCESS_KEY:")).toBeGreaterThan(config.indexOf("...vars,"));
    // Every setting .dev.vars.example names is blanked, by the config's own pattern, so .dev.vars cannot reach a test.
    const pattern = /^#?\s*([A-Z][A-Z0-9_]*)=/gm;
    expect(config).toContain(`/${pattern.source}/gm`);
    const named = [...files[".dev.vars.example"]!.matchAll(pattern)].map((m) => m[1]);
    expect(named).toContain("POC_ACCESS_KEY");
    // Each required secret, and the outbox key, gets a value that is plainly fake; the local-only settings are blank.
    const required = requiredSecrets(files[".dev.vars.example"]!);
    expect(required.length).toBeGreaterThan(0);
    for (const name of [...required, "POC_ACCESS_KEY"])
      expect(config).toMatch(new RegExp(`^ {10}${name}: "test-only-[a-z-]+-0123456789abcdef0123456789abcdef",$`, "m"));
    expect(config).toContain('PX_DEV_PRINT_SIGNIN_CODES: "",');
    expect(config).toContain('PX_RATE_LIMITS: "",');
    // No key appears twice in the bindings (TypeScript refuses an object literal with a repeated property).
    const keys = [...config.matchAll(/^ {10}([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]);
    expect(new Set(keys).size).toBe(keys.length);

    expect(files[TEST_SETUP]).toContain("await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);");

    // The example: /readyz, then sign-in, a workspace, an API key, a 401 and a create-and-list on the app's first table.
    const table = (JSON.parse(files["src/entities.json"]!) as Array<{ name: string }>)[0]!.name;
    // Every required field of the preset's first table has a value (story 14.52: a project names its lead).
    const body = table === "projects" ? '{"title":"Example title","lead_user_id":"Example lead_user_id"}' : '{"title":"Example title"}';
    const example = files[EXAMPLE_TEST]!;
    expect(example).toContain('appFetch("/readyz")');
    expect(example).toContain("expect(ready.ok).toBe(true);");
    // Story 4.28: the app's own test sees the request ID on /readyz.
    expect(example).toContain('expect(response.headers.get("x-request-id")).toMatch(');
    expect(example).toContain('await signIn("owner@example.test")');
    expect(example).toContain("await createWorkspace(user,");
    expect(example).toContain("await mintApiKey(user, workspaceId)");
    expect(example).toContain(`expect((await appFetch("/api/${table}")).status).toBe(401);`);
    expect(example).toContain(`await appFetch("/api/${table}", { method: "POST", key, body: ${body} })`);
    expect(example).toContain(`await appFetch("/api/${table}?limit=100", { key })`);
    // The helpers read the code from the existing key-gated outbox; no new route, and they wait for waitUntil, not a clock.
    const helpers = files[TEST_HELPERS]!;
    expect(helpers).toContain("/api/message-outbox?recipient=");
    expect(helpers).toContain('"x-poc-key": env.POC_ACCESS_KEY');
    expect(helpers).toContain("await waitOnExecutionContext(ctx);");
    expect(helpers).not.toMatch(/setTimeout|sleep|Date\.now/);
    expect(example).not.toMatch(/setTimeout|sleep|Date\.now|Math\.random/);
  });

  test("an app without sign-in, an outbox, workspaces or API keys gets the /readyz test alone", () => {
    const files = eject({ project: "plain-app", bricks: ["multi-workspace", "credit-wallet"] }, "vendor", true);
    expect((JSON.parse(files["package.json"]!) as Pkg).scripts.test).toBe(TEST_SCRIPT);
    const example = files[EXAMPLE_TEST]!;
    expect(example).toContain('appFetch("/readyz")');
    expect(example).not.toContain("signIn");
    expect(files[TEST_HELPERS]).not.toContain("export async function signIn");
    expect(files[VITEST_CONFIG]).toContain('POC_ACCESS_KEY: "",');
  });

  test("the example's table: the first with a collection route whose required fields it can fill; none, none", () => {
    const openapi = (...names: string[]) => JSON.stringify({ paths: Object.fromEntries(names.map((n) => [`/api/${n}`, {}])) });
    const entities = JSON.stringify([
      { name: "links", fields: [{ name: "target", type: "relation", relation: "notes", required: true }] },
      { name: "hidden", fields: [{ name: "title", type: "text", required: true }] },
      {
        name: "notes",
        fields: [
          { name: "title", type: "text", required: true },
          { name: "code", type: "text", required: true, maxLength: 4 },
          { name: "size", type: "number", required: true, min: 5 },
          { name: "done", type: "boolean", required: true },
          { name: "state", type: "enum", values: ["open", "shut"], required: true },
          { name: "due", type: "date", required: true },
          { name: "price", type: "money", currencies: ["INR"], required: true },
          { name: "note", type: "longtext" },
        ],
      },
    ]);
    expect(exampleTable({ "src/entities.json": entities, "openapi.json": openapi("links", "notes") })).toEqual({
      name: "notes",
      // A text field's value stays within its length limit (the table's CHECK would refuse a longer one).
      body: { title: "Example title", code: "Exam", size: 5, done: true, state: "open", due: "2026-01-01", price: { amount: 100, currency: "INR" } },
    });
    expect(exampleTable({ "src/entities.json": entities, "openapi.json": openapi("links") })).toBeUndefined();
    expect(exampleTable({ "openapi.json": openapi("notes") })).toBeUndefined();
    expect(exampleTable({ "src/entities.json": "not json", "openapi.json": openapi("notes") })).toBeUndefined();
  });

  test("required secrets are read from .dev.vars.example's notes; the binding name is checked", () => {
    const example = [
      "# a: required; generate one: openssl rand -hex 32",
      "ONE=",
      "",
      "# b: optional",
      "TWO=",
      "# c: required",
      "THREE=",
      "# from the blueprint's secret references",
      "FOUR=",
    ].join("\n");
    expect(requiredSecrets(example)).toEqual(["ONE", "THREE", "FOUR"]);
    expect(() => appTestFiles({ files: {}, binding: "DB; drop", header: "// h" })).toThrow("is not a binding name");
  });
});
