// Story 4.26: the tests eject writes into every app (and so every `npm create @tangebricks` template). The app gets
// vitest and @cloudflare/vitest-plugin at the versions this repository pins, a vitest config that runs the tests inside
// the Workers runtime on the app's own wrangler.jsonc (a local D1 database, the app's migrations applied before the tests,
// fake test-only values for its secrets, nothing remote), a `test` script, and one example test with its helpers beside it.
// The example signs a user in by emailed code (read back from the app's key-gated outbox, as `npm run dev` allows),
// creates a workspace, mints an API key, and uses it on one of the app's own tables. Each step is written only when the
// app has the routes it calls (read from src/index.ts and openapi.json); an app without them gets the /readyz test alone.
// Generic: it knows no brick by name.

/** The test runner and the Workers pool, at the exact versions the repository's own tests run (a test keeps them equal). */
export const VITEST_VERSION = "5.1.1";
export const VITEST_PLUGIN = "@cloudflare/vitest-plugin";
export const VITEST_PLUGIN_VERSION = "1.9.0";

/** Where the files land in the app. */
export const VITEST_CONFIG = "vitest.config.ts";
export const TEST_SETUP = "test/apply-migrations.ts";
export const TEST_ENV_TYPES = "test/env.d.ts";
export const TEST_HELPERS = "test/helpers.ts";
export const EXAMPLE_TEST = "test/app.test.ts";

/** The `test` script: one run of every test, the exit code nonzero when one fails. */
export const TEST_SCRIPT = "vitest run";

const DOC = "https://github.com/tangebricks/tangebricks/blob/main/docs/test-your-app.md";

/** The routes the sign-in, workspace and API-key steps call. */
const SEND_CODE = "/api/auth/email-otp/send-verification-otp";
const SIGN_IN = "/api/auth/sign-in/email-otp";
const OUTBOX = "/api/message-outbox";
const WORKSPACES = "/api/workspaces";
const API_KEYS = "/api/api-keys";

export interface AppTestsInput {
  /** The app's files as eject writes them (src/index.ts, openapi.json, src/entities.json, .dev.vars.example). */
  files: Readonly<Record<string, string>>;
  /** The D1 binding the app's migrations run on (wrangler.jsonc's first database). */
  binding: string;
  /** The "yours to edit" first line of the TypeScript files eject writes. */
  header: string;
}

type Field = {
  name: string;
  type: string;
  required?: boolean;
  values?: string[];
  min?: number;
  max?: number;
  maxLength?: number;
  currencies?: string[];
};
type Entity = { name: string; fields: Field[] };

/** A valid value of a field, for the example's create request; undefined for a type the example cannot invent (a relation). */
function sampleValue(field: Field): unknown {
  switch (field.type) {
    case "text":
    case "longtext":
      // Within the field's length limit (the table's CHECK refuses a longer value).
      return `Example ${field.name}`.slice(0, Math.max(1, field.maxLength ?? 500));
    case "number":
      return Math.min(Math.max(1, field.min ?? 1), field.max ?? Number.MAX_SAFE_INTEGER);
    case "boolean":
      return true;
    case "enum":
      return field.values?.[0];
    case "date":
      return "2026-01-01";
    case "money":
      return field.currencies?.[0] ? { amount: 100, currency: field.currencies[0] } : undefined;
    default:
      return undefined;
  }
}

/** The table the example creates and lists a row of: the first one with a collection route whose required fields it can fill. */
export function exampleTable(files: Readonly<Record<string, string>>): { name: string; body: Record<string, unknown> } | undefined {
  let entities: Entity[];
  let paths: Record<string, unknown>;
  try {
    entities = JSON.parse(files["src/entities.json"] ?? "[]") as Entity[];
    paths = (JSON.parse(files["openapi.json"] ?? "{}") as { paths?: Record<string, unknown> }).paths ?? {};
  } catch {
    return undefined;
  }
  for (const entity of Array.isArray(entities) ? entities : []) {
    if (!entity || typeof entity.name !== "string" || !Object.hasOwn(paths, `/api/${entity.name}`)) continue;
    const body: Record<string, unknown> = {};
    let fillable = true;
    for (const field of entity.fields ?? []) {
      if (!field.required) continue;
      const value = sampleValue(field);
      if (value === undefined) fillable = false;
      else body[field.name] = value;
    }
    if (fillable) return { name: entity.name, body };
  }
  return undefined;
}

/** Whether the app has every route the sign-in, workspace and API-key steps call. */
function hasSignInSteps(files: Readonly<Record<string, string>>): boolean {
  const index = files["src/index.ts"] ?? "";
  let paths: Record<string, unknown> = {};
  try {
    paths = (JSON.parse(files["openapi.json"] ?? "{}") as { paths?: Record<string, unknown> }).paths ?? {};
  } catch {
    return false;
  }
  return [SEND_CODE, SIGN_IN].every((path) => index.includes(`"${path}"`)) && [OUTBOX, WORKSPACES, API_KEYS].every((path) => Object.hasOwn(paths, path));
}

/**
 * The secrets the tests give a fake value: those .dev.vars.example marks required (`# <brick>: required...`) and those
 * from the blueprint's secret references (eject.ts devVarsExample writes both).
 */
export function requiredSecrets(example: string): string[] {
  const lines = example.split(/\r?\n/);
  const names: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const m = /^([A-Z][A-Z0-9_]*)=$/.exec(lines[i]!);
    if (m && /:\s*required\b|^# from the blueprint's secret references$/.test(lines[i - 1] ?? "")) names.push(m[1]!);
  }
  return names;
}

/** A fake value, plainly not a real secret, long enough for any length check. */
const fake = (name: string) => `test-only-${name.toLowerCase().replace(/_/g, "-")}-0123456789abcdef0123456789abcdef`;
/** The outbox's access key in the tests (a fake; it opens GET /api/message-outbox to the x-poc-key header). */
const OUTBOX_KEY = "POC_ACCESS_KEY";

function vitestConfig(input: AppTestsInput, signIn: boolean): string {
  // npm create's local-only settings (never in .dev.vars.example) are blank too, the outbox key aside.
  const local: Record<string, string> = { [OUTBOX_KEY]: signIn ? fake(OUTBOX_KEY) : "", PX_DEV_PRINT_SIGNIN_CODES: "", PX_RATE_LIMITS: "" };
  for (const name of requiredSecrets(input.files[".dev.vars.example"] ?? "")) if (!Object.hasOwn(local, name)) local[name] = fake(name);
  return [
    input.header,
    "// The app's tests (`npm test`) run inside the Workers runtime, on this app's wrangler.jsonc, with a local D1 database",
    `// that starts empty each run: ${TEST_SETUP} applies migrations/ to it before the tests. Remote bindings are off, so`,
    "// nothing reaches Cloudflare and no login is needed (a Workers AI call fails here, as under `npm run dev`).",
    `// How to run them and add one: ${DOC}`,
    'import { readFileSync } from "node:fs";',
    `import { cloudflareTest, readD1Migrations } from "${VITEST_PLUGIN}";`,
    'import { defineConfig } from "vitest/config";',
    "",
    "// The tests never use .dev.vars or a real secret. wrangler reads .dev.vars when there is one, so every setting",
    "// .dev.vars.example names is blank here, as are the local-only ones npm create puts in .dev.vars, unless",
    "// wrangler.jsonc sets it under `vars` (then the tests get that value, as the deployed app does). The tests' own",
    "// values follow, all fake.",
    "const blank = Object.fromEntries(",
    '  [...readFileSync(".dev.vars.example", "utf8").matchAll(/^#?\\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => [m[1]!, ""]),',
    ");",
    "// wrangler.jsonc's comments are whole lines.",
    'const { vars = {} } = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\\s*\\/\\/.*$/gm, "")) as { vars?: Record<string, unknown> };',
    "",
    "export default defineConfig(async () => ({",
    "  plugins: [",
    "    cloudflareTest({",
    '      wrangler: { configPath: "./wrangler.jsonc" },',
    "      remoteBindings: false,",
    "      miniflare: {",
    "        bindings: {",
    "          ...blank,",
    "          ...vars,",
    ...Object.entries(local).map(([name, value]) => `          ${name}: ${JSON.stringify(value)},`),
    `          // The migrations, read here (in Node) and applied inside the runtime by ${TEST_SETUP}.`,
    '          TEST_MIGRATIONS: await readD1Migrations("./migrations"),',
    "        },",
    "      },",
    "    }),",
    "  ],",
    "  test: {",
    `    setupFiles: ["./${TEST_SETUP}"],`,
    "  },",
    "}));",
    "",
  ].join("\n");
}

function setupFile(input: AppTestsInput): string {
  return [
    input.header,
    "// Runs before each test file: the app's migrations, applied to the local D1 database the tests run on and recorded",
    "// in d1_migrations, as `wrangler d1 migrations apply` records them (so /readyz sees them applied).",
    'import { applyD1Migrations } from "cloudflare:test";',
    'import { env } from "cloudflare:workers";',
    "",
    `await applyD1Migrations(env.${input.binding}, env.TEST_MIGRATIONS);`,
    "",
  ].join("\n");
}

function envTypes(input: AppTestsInput, signIn: boolean): string {
  return [
    input.header,
    "// The types of the tests: the cloudflare:test module, and the bindings the tests read (vitest.config.ts sets them).",
    `/// <reference types="${VITEST_PLUGIN}/types" />`,
    "",
    "declare namespace Cloudflare {",
    "  interface Env {",
    `    ${input.binding}: D1Database;`,
    '    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];',
    ...(signIn ? [`    ${OUTBOX_KEY}: string;`] : []),
    "  }",
    "}",
    "",
  ].join("\n");
}

function helpersFile(input: AppTestsInput, signIn: boolean): string {
  const L = [
    input.header,
    "// Helpers for the tests: one request to the app, and (when the app has sign-in) a signed-in user, a workspace and an",
    "// API key, made through the app's own routes. Copy them into a test of your own.",
    'import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";',
    'import { env } from "cloudflare:workers";',
    'import worker from "../src/index.ts";',
    "",
    "/** The origin of every test request (the app trusts its own origin). */",
    'export const ORIGIN = "http://localhost";',
    "",
    "type Handler = { fetch(request: Request, env: unknown, ctx: ExecutionContext): Response | Promise<Response> };",
    "",
    "export interface AppRequest {",
    '  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";',
    "  /** Sent as JSON. */",
    "  body?: unknown;",
    "  headers?: Record<string, string>;",
    "  /** An API key, sent as `Authorization: Bearer <key>`. */",
    "  key?: string;",
    "  /** A signed-in user's session. */",
    "  user?: User;",
    "}",
    "",
    "/** A signed-in user: the session cookies the app set. */",
    "export interface User {",
    "  cookie: string;",
    "}",
    "",
    "/**",
    " * One request to the app, handled by its own Worker (src/index.ts) in this runtime. It resolves once the app's work",
    " * after the answer (waitUntil: a mail sent, an audit row written) has finished too, so a test never has to wait for it.",
    " */",
    "export async function appFetch(path: string, request: AppRequest = {}): Promise<Response> {",
    '  const method = request.method ?? "GET";',
    '  const headers: Record<string, string> = { accept: "application/json", ...request.headers };',
    "  if (request.key) headers.authorization = `Bearer ${request.key}`;",
    "  if (request.user) headers.cookie = request.user.cookie;",
    "  // A browser sends its origin on a write; the app refuses a cookie-authenticated write without it.",
    '  if (method !== "GET") headers.origin = ORIGIN;',
    '  if (request.body !== undefined) headers["content-type"] = "application/json";',
    "  const init: RequestInit = { method, headers };",
    "  if (request.body !== undefined) init.body = JSON.stringify(request.body);",
    "  const ctx = createExecutionContext();",
    "  const response = await (worker as unknown as Handler).fetch(new Request(`${ORIGIN}${path}`, init), env, ctx);",
    "  await waitOnExecutionContext(ctx);",
    "  return response;",
    "}",
    "",
    "/** The response's JSON body, failing with the status and text when it is not the expected status. */",
    "export async function expectJson<T = Record<string, unknown>>(response: Response, status: number, what: string): Promise<T> {",
    "  const text = await response.text();",
    "  if (response.status !== status) throw new Error(`${what}: answered ${response.status}, not ${status}: ${text.slice(0, 500)}`);",
    "  return JSON.parse(text) as T;",
    "}",
  ];
  if (signIn)
    L.push(
      "",
      "/**",
      " * Signs a user in by emailed code, as the app's sign-in page does (an unknown email is signed up). The app stores its",
      ` * mail in its outbox when no mail provider is set; the tests read the code back with the outbox's fake access key.`,
      " */",
      'export async function signIn(email: string, name = "Test User"): Promise<User> {',
      `  await expectJson(await appFetch("${SEND_CODE}", { method: "POST", body: { email, type: "sign-in" } }), 200, "sending the sign-in code");`,
      "  const outbox = await appFetch(`" + OUTBOX + '?recipient=${encodeURIComponent(email)}`, { headers: { "x-poc-key": env.' + OUTBOX_KEY + " } });",
      '  const { messages = [] } = await expectJson<{ messages?: Array<{ kind?: string; body?: string }> }>(outbox, 200, "reading the outbox");',
      '  const code = /\\b(\\d{6})\\b/.exec(messages.find((m) => m.kind === "email-otp")?.body ?? "")?.[1];',
      "  if (!code) throw new Error(`no sign-in code mail to ${email} in the outbox`);",
      `  const signedIn = await appFetch("${SIGN_IN}", { method: "POST", body: { email, otp: code, name } });`,
      '  await expectJson(signedIn, 200, "signing in with the code");',
      "  const cookie = signedIn.headers",
      "    .getSetCookie()",
      '    .map((line) => line.split(";")[0]!.trim())',
      '    .filter((pair) => pair.includes("=") && !pair.endsWith("="))',
      '    .join("; ");',
      '  if (!cookie) throw new Error("signing in set no session cookie");',
      "  return { cookie };",
      "}",
      "",
      "/** Creates a workspace the user owns; its id. */",
      "export async function createWorkspace(user: User, name: string): Promise<string> {",
      `  const created = await appFetch("${WORKSPACES}", { method: "POST", user, body: { name } });`,
      '  const { workspace } = await expectJson<{ workspace?: { id?: string } }>(created, 201, "creating a workspace");',
      '  if (typeof workspace?.id !== "string") throw new Error("the new workspace has no id");',
      "  return workspace.id;",
      "}",
      "",
      "/** Mints an API key of the workspace (all scopes); the key itself, shown once. */",
      'export async function mintApiKey(user: User, workspaceId: string, name = "test key"): Promise<string> {',
      `  const minted = await appFetch("${API_KEYS}", { method: "POST", user, headers: { "x-workspace-id": workspaceId }, body: { name, scopes: ["*"] } });`,
      '  const { rawKey } = await expectJson<{ rawKey?: string }>(minted, 201, "minting an API key");',
      '  if (typeof rawKey !== "string") throw new Error("the API key was not returned");',
      "  return rawKey;",
      "}",
    );
  L.push("");
  return L.join("\n");
}

function exampleTest(input: AppTestsInput, signIn: boolean, table: { name: string; body: Record<string, unknown> } | undefined): string {
  const imports = signIn && table ? "appFetch, createWorkspace, expectJson, mintApiKey, signIn" : "appFetch, expectJson";
  const L = [
    input.header,
    "// The example test: copy it to test a route of your own. Each test file starts from a database with the app's",
    `// migrations applied (${TEST_SETUP}). Run with \`npm test\`; ${DOC}`,
    'import { describe, expect, test } from "vitest";',
    `import { ${imports} } from "./helpers.ts";`,
    "",
    'describe("the app", () => {',
    '  test("is ready once its migrations are applied", async () => {',
    '    const response = await appFetch("/readyz");',
    "    // Every response carries a request ID: look a failing request up by it in Workers Logs.",
    '    expect(response.headers.get("x-request-id")).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);',
    '    const ready = await expectJson<{ ok?: boolean }>(response, 200, "GET /readyz");',
    "    expect(ready.ok).toBe(true);",
    "  });",
  ];
  if (signIn && table) {
    const path = `/api/${table.name}`;
    L.push(
      "",
      `  test("serves ${table.name} to a workspace's API key, and nothing to a request without a credential", async () => {`,
      '    const user = await signIn("owner@example.test");',
      '    const workspaceId = await createWorkspace(user, "Example workspace");',
      "    const key = await mintApiKey(user, workspaceId);",
      "",
      `    expect((await appFetch("${path}")).status).toBe(401);`,
      "",
      `    const created = await appFetch("${path}", { method: "POST", key, body: ${JSON.stringify(table.body)} });`,
      `    const { item } = await expectJson<{ item: { id: string } }>(created, 201, "POST ${path}");`,
      `    const listed = await expectJson<{ items: Array<{ id: string }> }>(await appFetch("${path}?limit=100", { key }), 200, "GET ${path}");`,
      "    expect(listed.items.map((row) => row.id)).toContain(item.id);",
      "  });",
    );
  }
  L.push("});", "");
  return L.join("\n");
}

/** The test files eject writes, by path. */
export function appTestFiles(input: AppTestsInput): Record<string, string> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(input.binding)) throw new Error(`"${input.binding}" is not a binding name`);
  const signIn = hasSignInSteps(input.files);
  const table = signIn ? exampleTable(input.files) : undefined;
  return {
    [VITEST_CONFIG]: vitestConfig(input, signIn && table !== undefined),
    [TEST_SETUP]: setupFile(input),
    [TEST_ENV_TYPES]: envTypes(input, signIn && table !== undefined),
    [TEST_HELPERS]: helpersFile(input, signIn && table !== undefined),
    [EXAMPLE_TEST]: exampleTest(input, signIn, table),
  };
}

/**
 * The app's package.json with the `test` script and the test devDependencies (vitest and its Workers pool, and Node's
 * types, which vitest's own types need, at `nodeTypesVersion`).
 */
export function withTestScript(packageJson: string, nodeTypes: { name: string; version: string }): string {
  const pkg = JSON.parse(packageJson) as { scripts?: Record<string, string>; devDependencies?: Record<string, string> };
  const devDependencies = { ...pkg.devDependencies, [VITEST_PLUGIN]: VITEST_PLUGIN_VERSION, [nodeTypes.name]: nodeTypes.version, vitest: VITEST_VERSION };
  pkg.scripts = { ...pkg.scripts, test: TEST_SCRIPT };
  pkg.devDependencies = Object.fromEntries(Object.entries(devDependencies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return `${JSON.stringify(pkg, null, 2)}\n`;
}
