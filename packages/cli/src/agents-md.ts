// Story 4.25: the AGENTS.md eject writes into every app (and so every `npm create @tangebricks` template), and the
// CLAUDE.md beside it that only imports it. AGENTS.md is for a coding agent working inside the app: its layout, the npm
// scripts its package.json really has, its bricks (each with its version, its settings as assembled and where its docs
// are), how a table and a route are added the way the bricks do it, its MCP server, and the rules. It is built from what
// eject already knows (the assembled lock, the brick packages and the files it writes), so it always matches the app.
// Creating and first deploying an app is docs/start.txt's job: AGENTS.md links it rather than repeating it.
// Generic: it knows no brick by name.

/** The file names, at the root of the app. */
export const AGENTS_FILE = "AGENTS.md";
export const CLAUDE_FILE = "CLAUDE.md";

/** CLAUDE.md: Claude Code reads it; it imports AGENTS.md, the one source, so the two cannot drift. */
export const CLAUDE_MD = ["@AGENTS.md", "", "AGENTS.md is the source of this app's agent guide; edit that file, not this one.", ""].join("\n");

const REPO = "https://github.com/tangebricks/tangebricks/blob/main";
const doc = (path: string) => `${REPO}/${path}`;

export interface AgentsMdInput {
  /** The app's files as eject writes them (package.json and src/index.ts at least). */
  files: Readonly<Record<string, string>>;
  /** The bricks as assembled (project.json's `bricks`), in mount order. */
  bricks: ReadonlyArray<{ id: string; version?: string; settings?: Record<string, unknown> }>;
  /** The npm package of a brick (its manifest's worker.package). */
  packageOf: (id: string) => string | undefined;
  /** Where the @tangebricks packages come from: npm ("registry") or copies under vendor/ ("vendor"). */
  mode: "registry" | "vendor";
  /** The published packages: a brick whose package is published has a reference page under docs/bricks/. */
  published: ReadonlySet<string>;
  /** The D1 binding the app's code reads its database from (wrangler.jsonc's first database). */
  binding: string;
}

/** Inline code for a Markdown table cell: pipes escaped, one line, and a longer fence when the text has a backtick. */
function cellCode(text: string): string {
  const flat = text.replace(/\s+/g, " ").replace(/\|/g, "\\|");
  return flat.includes("`") ? `\`\` ${flat} \`\`` : `\`${flat}\``;
}

function settingsCell(settings: Record<string, unknown> | undefined): string {
  const entries = Object.entries(settings ?? {});
  if (entries.length === 0) return "none";
  return entries.map(([key, value]) => cellCode(`${key}=${typeof value === "string" ? JSON.stringify(value) : String(value)}`)).join(" ");
}

/**
 * The packages on the publish list, for an eject with --vendor (registry mode has the list already). None when it cannot
 * be read: the guide then links no reference page, and says nothing wrong.
 */
export function publishedOrNone(source: { published(): readonly string[] }): ReadonlySet<string> {
  try {
    return new Set(source.published());
  } catch {
    return new Set();
  }
}

/** What `npm run dev` does, and when a new table's migration runs: npm create's dev applies the local migrations first. */
const DEV = {
  plain:
    '- `npm run dev`: runs the app on http://localhost:8787. It does not apply the migrations: README.md, "Run locally", has the command that does (run it first, and after adding a migration).',
  migrates: "- `npm run dev`: applies the migrations to a local D1 database, then runs the app on http://localhost:8787.",
};
const NEW_TABLE = {
  plain: 'Apply its migration locally (README.md, "Run locally"), then restart `npm run dev`.',
  migrates: "Restart `npm run dev` to apply its migration.",
};

/**
 * The guide of an app whose `npm run dev` was rewired to apply the local migrations first (npm create's templates,
 * packages/create/scripts/build-templates.ts). Throws when the guide does not describe the plain `wrangler dev`.
 */
export function withMigratingDev(guide: string): string {
  if (guide.split(DEV.plain).length !== 2) throw new Error("AGENTS.md: no plain npm run dev line to rewrite");
  return guide.replace(DEV.plain, DEV.migrates).split(NEW_TABLE.plain).join(NEW_TABLE.migrates);
}

/** What each npm script the guide names does, in the order listed; a script the app does not have is left out. */
const SCRIPTS: ReadonlyArray<[name: string, what: string]> = [
  ["typecheck", "type-checks the app. Run it after every change."],
  [
    "test",
    "runs the app's tests (`test/`) in the Workers runtime, on a local D1 database with the migrations applied. Run it after every change, and add a test for each route you add (" +
      doc("docs/test-your-app.md") +
      ").",
  ],
  ["build", "bundles the Worker into `dist/` without deploying."],
  ["add-entity", "adds a table (below)."],
  ["client", "writes `client/api.types.ts` from `openapi.json`. Run it after every change to `openapi.json`: `npm run typecheck` fails until you do."],
  ["deploy", "deploys the app to Cloudflare. Ask the user first (rule 1)."],
];

/** A table's list route, for the example; undefined when the app has no table. */
function exampleRoute(files: Record<string, string>): string | undefined {
  const paths = (JSON.parse(files["openapi.json"] ?? "{}") as { paths?: Record<string, { get?: { operationId?: string } }> }).paths ?? {};
  const names = (JSON.parse(files["src/entities.json"] ?? "[]") as Array<{ name: string }>).map((entity) => `list_${entity.name}`);
  return Object.keys(paths).find((path) => names.includes(paths[path]?.get?.operationId ?? ""));
}

/** The app's AGENTS.md. */
export function agentsMd(input: AgentsMdInput): string {
  const { files, mode, binding } = input;
  const has = (path: string) => Object.hasOwn(files, path);
  const scripts = (JSON.parse(files["package.json"] ?? "{}") as { scripts?: Record<string, string> }).scripts ?? {};
  const vendor = mode === "vendor";
  // npm create's dev script applies the local migrations first; plain eject's is `wrangler dev` alone.
  const devMigrates = /migrations apply/.test(scripts.dev ?? "");
  const entities = has("src/entities.json");
  const addEntity = Object.hasOwn(scripts, "add-entity");
  const mcp = has("mcp-tools.json") && (files["src/index.ts"] ?? "").includes('app.all("/mcp"');
  const workflowDeploys = (files[".github/workflows/deploy.yml"] ?? "").includes("wrangler deploy");
  const L: string[] = [];

  L.push(
    "# Agent guide for this app",
    "",
    "This is a Tangebricks app: a Cloudflare Worker (a Hono app) with a D1 database, made from the bricks listed below.",
    "This file is for an AI coding agent working inside it; `CLAUDE.md` imports it. To create an app or deploy one for",
    `the first time, follow ${doc("docs/start.txt")} instead; this file does not repeat it.`,
    "`README.md` has the run, deploy and upgrade steps for people.",
    "",
    "## Rules",
    "",
    "1. Ask the user before every `npm run deploy`, and before anything else that changes the deployed app (`wrangler",
    "   deploy`, `wrangler secret put`, a `wrangler d1` command with `--remote`). Say which Cloudflare account and app first,",
    "   and wait for a yes.",
  );
  if (workflowDeploys)
    L.push(
      "   Pushing to main deploys too, once the repository has the Cloudflare secrets (`.github/workflows/deploy.yml`): ask",
      "   before pushing to main as well.",
    );
  L.push(
    "2. Never commit secrets or `.dev.vars` (the local secrets; `.gitignore` lists it, keep it there). Never write a",
    "   secret, an API key or a sign-in code into a committed file: read them from environment variables.",
    "3. Test keys only. Any provider key (payments, email, OAuth) must be a test or sandbox key; if the user hands you a",
    "   live key, stop and ask. Payments are in beta and test mode only: take no real money.",
    vendor
      ? "4. The `@tangebricks/*` packages are copies under `vendor/`, as TypeScript source: change them there. Never edit files"
      : "4. Never edit files under `node_modules/`. The `@tangebricks/*` packages there are built JavaScript, replaced on every",
    vendor
      ? "   under `node_modules/`; they are replaced on every install."
      : "   install. To own a package's code, the user ejects the app again with `--vendor`, from a checkout of the Tangebricks",
    ...(vendor ? [] : [`   repository; it copies their TypeScript source into the app (${doc("docs/eject.md")}).`]),
    "5. Never change a migration that has already run, locally or deployed: the app compares each one's sha256 with the one",
    "   recorded when it ran. Change a schema with a new migration.",
    "",
    "## Layout",
    "",
    "- `src/index.ts`: the Worker. It mounts every route (each brick's under `/api`, and `/readyz`" + (mcp ? " and `/mcp`" : "") + "), and its",
    "  `MIGRATIONS` list names every migration `/readyz` waits for.",
  );
  if (entities) L.push("- `src/entities.json`: the app's own tables.");
  L.push("- `migrations/`: the D1 migrations, run in file-name order.");
  if (has("vitest.config.ts")) L.push("- `test/`: the app's tests (`test/app.test.ts` is the example to copy); `vitest.config.ts` runs them.");
  if (has("openapi.json")) L.push("- `openapi.json`: the description of the app's HTTP API.");
  if (has("client/api.ts")) L.push("- `client/api.ts`: the typed client for that API (below). `client/api.types.ts` is generated: never edit it by hand.");
  if (mcp) L.push("- `mcp-tools.json`: the MCP tools derived from the bricks' routes.");
  L.push(
    "- `wrangler.jsonc`: the Worker's configuration (its bindings and its D1 database).",
    "- `.dev.vars.example`: every secret and setting the app reads, without values. Local values go in `.dev.vars`.",
    "- `project.json`: a record of what was assembled (bricks, versions, settings). Nothing reads it.",
  );
  if (vendor) L.push("- `vendor/`: the `@tangebricks/*` packages the app uses, as TypeScript source.");
  L.push("", "## Commands", "");
  if (Object.hasOwn(scripts, "dev")) L.push(devMigrates ? DEV.migrates : DEV.plain);
  for (const [name, what] of SCRIPTS) {
    if (!Object.hasOwn(scripts, name)) continue;
    // Story 4.26: `npm test`, and the deploy workflow runs it before it deploys.
    const gate = name === "test" && workflowDeploys ? " The deploy workflow runs it first: a failing test stops the deploy." : "";
    L.push(`- \`${name === "test" ? "npm test" : `npm run ${name}`}\`: ${what}${gate}`);
  }

  L.push(
    "",
    "## Bricks",
    "",
    "The bricks this app was assembled with, in assembly order, each with the settings it was assembled with.",
    "Each brick's reference page lists its routes, settings, secrets and test results; its README is in its package.",
    "",
    "| Brick | Version | Settings | Docs |",
    "| :-- | :-- | :-- | :-- |",
  );
  for (const brick of input.bricks) {
    const pkg = input.packageOf(brick.id);
    const docs: string[] = [];
    if (pkg && vendor) {
      const readme = `vendor/${pkg.split("/").pop()}/README.md`;
      if (has(readme)) docs.push(`\`${readme}\``);
    } else if (pkg) docs.push(`\`node_modules/${pkg}/README.md\``);
    if (pkg && input.published.has(pkg)) docs.push(`[reference](${doc(`docs/bricks/${brick.id}.md`)})`);
    L.push(`| ${brick.id} | ${brick.version ?? "?"} | ${settingsCell(brick.settings)} | ${docs.join(", ") || "none"} |`);
  }

  L.push("", "## Adding a table", "");
  if (addEntity)
    L.push(
      "Run `npm run add-entity <name> [field:type ...]`, for example `npm run add-entity notes title:text! done:boolean`",
      "(quote `title:text!` if the shell treats `!` specially). It writes everything a table needs, together: its",
      "declaration in `src/entities.json`, a new migration, its entry in `MIGRATIONS`, its OpenAPI description and its",
      "privacy rule. Never add a table by editing only one of those files. Run it with no name for its usage. The table",
      "gets routes under `/api/<name>`" +
        (mcp ? " and MCP tools" : "") +
        ", bound to the caller's workspace. " +
        (devMigrates ? NEW_TABLE.migrates : NEW_TABLE.plain),
      `Field types: ${doc("docs/add-a-table.md")}`,
    );
  else
    L.push(
      "A table needs its declaration, a new migration, its entry in `MIGRATIONS`, its OpenAPI description and its privacy",
      "rule, all together: never add one by editing only one of those files. Follow the steps by hand in",
      doc("docs/add-a-table.md#by-hand"),
    );
  if (entities) L.push("", "A table `<name>` from `src/entities.json` is the SQL table `ent_<name>` (`tableName` in `@tangebricks/sdk`).");

  L.push(
    "",
    "## Adding a route",
    "",
    "Mount it in `src/index.ts` (or a module of yours that `src/index.ts` imports), under `/api`, the way the bricks'",
    "routes are written:",
    "",
    "- **The caller and the workspace come from the request context, never from the client.** Give your path the same",
    "  `app.use(...)` lines `src/index.ts` gives a brick's own paths (search it for one of that brick's paths): they check",
    '  the caller and their workspace and set `c.get("ctx")` (a `RequestContext` from `@tangebricks/sdk`: `userId`,',
    "  `workspaceId`, `role`). Never take a workspace id from the body or the query string.",
    "- **Workspace data only through `scoped()`** from `@tangebricks/sdk`: `scoped(c.env." + binding + ", ctx.workspaceId)` binds every",
    "  query to the workspace. Never run a raw `c.env." + binding + ".prepare(...)` query on a workspace table: it can read and",
    "  change another workspace's rows.",
    "- **Every route that changes data checks a permission first**, with `requirePermission` from `@tangebricks/sdk`,",
    "  before it reads the body or writes anything, and returns its refusal. Declare your permissions as a table, as each",
    "  brick does (`<resource>.<action>` ids; the roles allowed by default are `owner`, `admin`, `member`):",
    "",
    "```ts",
    'import { requirePermission, scoped } from "@tangebricks/sdk";',
    'import type { PermissionTable, RequestContext } from "@tangebricks/sdk";',
    "",
    "const APP_PERMISSIONS = {",
    '  brick: "app",',
    '  permissions: { "notes.archive": { description: "Archive a note of the workspace", defaultRoles: ["owner", "admin"] } },',
    "} as const satisfies PermissionTable;",
    "",
    "// The first lines of the handler:",
    'const denied = await requirePermission(c, APP_PERMISSIONS, "notes.archive");',
    "if (denied) return denied;",
    'const ctx = c.get("ctx") as RequestContext;',
    `const db = scoped(c.env.${binding}, ctx.workspaceId);`,
    "```",
    "",
    '- **Errors have one shape**: `{ "error": { "code": "...", "message": "..." } }` with a 4xx status.',
    "",
    `The rules in full, with the checks the bricks pass: ${doc("docs/brick-authoring.md#routes")}`,
  );

  if (has("client/api.ts"))
    L.push(
      "",
      "## Calling the API",
      "",
      "Call the app's API with the client in `client/api.ts`, never with a `fetch` of your own: paths, input and answers are typed.",
      "",
      "```ts",
      'import { createClient } from "./client/api";',
      "",
      "const api = createClient({ workspaceId });",
      `const answer = await api.get("${exampleRoute(files) ?? "/api/<table>"}");`,
      "if (!answer.ok) throw new Error(`${answer.error.code}: ${answer.error.message}`);",
      "answer.data; // typed",
      "```",
      "",
      "A route you add is not in `openapi.json`: describe it there (path, input, answers), then run `npm run client`. For a",
      "route that is not described, `api.request<Answer>(method, path, { body })` says what you expect; check it against the",
      `route's code. Never put an API key in code a browser runs. Guide: ${doc("docs/typed-client.md")}`,
    );

  if (mcp)
    L.push(
      "",
      "## The app's MCP server",
      "",
      "The app serves its own MCP server at `/mcp` (http://localhost:8787/mcp under `npm run dev`). A client needs an API",
      "key of the app, sent as `Authorization: Bearer <key>`; step 6 of start.txt (linked above) says how to mint one. Keep",
      "the key in an environment variable, never in a committed file. Each tool call runs as the key (its workspace and",
      "scopes) and is written to the app's audit log. The tools are the eligible brick routes in `mcp-tools.json`" + (entities ? ", plus" : "."),
      ...(entities ? ["five per table in `src/entities.json`."] : []),
      `Rules and tools: ${doc("docs/mcp-on-your-app.md")}`,
    );

  L.push(
    "",
    "## When something fails",
    "",
    "Every response carries `x-request-id`; look that ID up in Workers Logs. Never log secrets, tokens, codes, emails or bodies.",
    "",
    `Troubleshooting: ${doc("docs/troubleshooting.md")}`,
    "",
  );
  return L.join("\n");
}
