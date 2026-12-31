// Files eject adds that the assembler does not write (story 6.6): the database hand-over script, the GitHub Actions
// deploy workflow, the static-asset fallback the Tangebricks deploy wrapper used to provide, and a .gitattributes that
// keeps the migrations byte for byte. Generic: none of it knows a brick.
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import type { AddEntityConfig } from "./add-entity.ts";
import { API_TYPES } from "./api-client.ts";

/** Where the hand-over command lands in the ejected folder (run with `npm run adopt-database -- --remote`). */
export const ADOPT_SCRIPT = "scripts/adopt-database.mjs";
/** The hand-over's code, which the command imports (and tests can import without running the command). */
export const ADOPT_LIBRARY = "scripts/adopt-database.lib.mjs";
/** The deploy workflow the builder's repository runs. */
export const DEPLOY_WORKFLOW = ".github/workflows/deploy.yml";
/** The ejected app's static-asset fallback (only when the app has public/ files and an assets binding). */
export const ASSETS_MODULE = "src/ejected-assets.ts";
/** The repository secrets the deploy workflow reads; wrangler takes them from the environment. */
export const WORKFLOW_SECRETS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"] as const;
/**
 * The GitHub Actions the workflow uses, pinned to the commit of a release (the version in a comment beside each), at the
 * major versions this repository's own CI runs. A tag can be moved; a commit cannot.
 */
export const WORKFLOW_ACTIONS = {
  checkout: { uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", version: "v7.0.1" },
  setupNode: { uses: "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1", version: "v7.1.0" },
} as const;
/** The Node.js major the workflow builds with (this repository's own CI uses the same). */
export const WORKFLOW_NODE = "24";
/** The last line of the TypeScript source: it runs `main` only when the module is the command (not when imported). */
const SOURCE_FOOTER = /\nif \(process\.argv\[1\] && resolve\(process\.argv\[1\]\) === fileURLToPath\(import\.meta\.url\)\)[^\n]*\n?$/;

/**
 * A TypeScript source of this package (checked and tested here) as plain JavaScript, its types removed. The source is
 * `beside` this module in the repository (src/), or, when this module runs from an installed package's built dist/
 * (story 4.2), `shipped` in the src/ the package ships beside it. (Literal URLs, so the unused-code check sees the file.)
 */
function scriptLibrary(header: string, beside: URL, shipped: URL, footer: boolean): string {
  const file = beside.pathname.split("/").pop();
  const source = readFileSync(existsSync(beside) ? beside : shipped, "utf8").replace(/\r\n/g, "\n");
  if (footer && !SOURCE_FOOTER.test(source)) throw new Error(`${file} does not end with its command footer`);
  const out = ts.transpileModule(footer ? source.replace(SOURCE_FOOTER, "\n") : source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true, removeComments: false },
  });
  return `${header}\n${out.outputText.replace(/\r\n/g, "\n")}`;
}

/**
 * The hand-over's code as plain JavaScript, without the source's own "am I the command" footer. It imports only `node:`
 * modules, so it runs with `node` and nothing installed but wrangler.
 */
export function adoptLibrary(header: string): string {
  return scriptLibrary(header, new URL("./adopt-database.ts", import.meta.url), new URL("../src/adopt-database.ts", import.meta.url), true);
}

/** Story 4.18: where `npm run add-entity` lands in an ejected app, and its code (add-entity.ts as JavaScript). */
export const ADD_ENTITY_SCRIPT = "scripts/add-entity.mjs";
export const ADD_ENTITY_LIBRARY = "scripts/add-entity.lib.mjs";

/**
 * Story 4.18: the add-entity code. It imports the SDK's entity rules from the app's installed @tangebricks/sdk (its
 * built JavaScript), so it is written only for a registry-mode app.
 */
export function addEntityLibrary(header: string): string {
  const library = scriptLibrary(header, new URL("./add-entity.ts", import.meta.url), new URL("../src/add-entity.ts", import.meta.url), false);
  const from = 'from "./api-client.ts"';
  if (!library.includes(from)) throw new Error(`add-entity.ts no longer imports ${from}`);
  return library.replace(from, `from "./${CLIENT_LIBRARY.slice("scripts/".length)}"`);
}

/** Story 15.11: the app's typed API client, and where `npm run client` (api-client.ts as JavaScript) lands. */
const CLIENT_FILE = "client/api.ts";
export const CLIENT_SCRIPT = "scripts/api-client.mjs";
export const CLIENT_LIBRARY = "scripts/api-client.lib.mjs";
const CLIENT_COMMAND = `node ${CLIENT_SCRIPT}`;
const CLIENT_CHECK = `node ${CLIENT_SCRIPT} --check`;
const TYPECHECK = "tsc --noEmit";

/** The client and its command. The types are written from the app's openapi.json, which is not known here. */
export function clientFiles(header: string): Record<string, string> {
  const [beside, shipped] = [new URL("./client/api.ts", import.meta.url), new URL("../src/client/api.ts", import.meta.url)];
  return {
    [CLIENT_FILE]: readFileSync(existsSync(beside) ? beside : shipped, "utf8").replace(/\r\n/g, "\n"),
    [CLIENT_LIBRARY]: scriptLibrary(header, new URL("./api-client.ts", import.meta.url), new URL("../src/api-client.ts", import.meta.url), false),
    [CLIENT_SCRIPT]: [
      header,
      `// Writes ${API_TYPES} from openapi.json: npm run client [-- --check]. The code is in api-client.lib.mjs.`,
      `import { main } from "./${CLIENT_LIBRARY.slice("scripts/".length)}";`,
      "",
      "process.exitCode = main(process.argv.slice(2));",
      "",
    ].join("\n"),
  };
}

/** Story 15.12: where `npm run account` (account-screens.ts as JavaScript) lands in an app with the account screens. */
export const ACCOUNT_SCRIPT = "scripts/account-screens.mjs";
const ACCOUNT_LIBRARY = "scripts/account-screens.lib.mjs";

/** The command that builds and checks the account screens. */
export function accountCommand(header: string): Record<string, string> {
  return {
    [ACCOUNT_LIBRARY]: scriptLibrary(header, new URL("./account-screens.ts", import.meta.url), new URL("../src/account-screens.ts", import.meta.url), false),
    [ACCOUNT_SCRIPT]: [
      header,
      "// Builds the account screens: npm run account [-- --check]. The code is in account-screens.lib.mjs.",
      `import { main } from "./${ACCOUNT_LIBRARY.slice("scripts/".length)}";`,
      "",
      "process.exitCode = main(process.argv.slice(2));",
      "",
    ].join("\n"),
  };
}

/** package.json with the `client` script and its check in front of `typecheck`; a script of the user's own is kept, with a note. */
export function withClientScripts(packageText: string): { text: string; notes: string[] } {
  const pkg = JSON.parse(packageText) as { scripts?: Record<string, string> };
  const scripts = { ...pkg.scripts };
  const notes: string[] = [];
  const command = CLIENT_COMMAND;
  if (scripts.client === undefined) scripts.client = command;
  else if (scripts.client !== command) notes.push(`package.json has a "client" script of its own: run \`${command}\` where the guide says \`npm run client\``);
  if (scripts.typecheck === TYPECHECK) scripts.typecheck = `${CLIENT_CHECK} && ${TYPECHECK}`;
  else if (!scripts.typecheck?.includes(CLIENT_CHECK)) notes.push(`add \`${CLIENT_CHECK}\` to the check you run, so that old types are noticed`);
  if (JSON.stringify(scripts) === JSON.stringify(pkg.scripts)) return { text: packageText, notes };
  const text = `${JSON.stringify({ ...pkg, scripts }, null, 2)}\n`;
  return { text: packageText.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text, notes };
}

/**
 * Story 4.18: the add-entity command, with what eject knows and the app does not: the route names a table may not take
 * (every brick's, as the assembler checks a blueprint's tables) and where the app's entity routes are.
 */
export function addEntityCommand(header: string, config: AddEntityConfig): string {
  return [
    header,
    "// Adds a table: npm run add-entity <name> [field:type ...]. The code is in add-entity.lib.mjs; see its first lines.",
    `import { main } from "./${ADD_ENTITY_LIBRARY.slice("scripts/".length)}";`,
    "",
    `const config = ${JSON.stringify({ reserved: config.reserved, api: config.api })};`,
    "process.exitCode = main(process.argv.slice(2), config);",
    "",
  ].join("\n");
}

/**
 * The hand-over command. It runs `main` unconditionally: comparing the script's path with process.argv[1] fails through
 * symlinks, junctions and substituted drives, and the command would then exit 0 having done nothing.
 */
export function adoptCommand(header: string): string {
  const library = ADOPT_LIBRARY.slice("scripts/".length);
  return [
    header,
    "// The database hand-over: node scripts/adopt-database.mjs (--remote | --local) [--database <name or binding>]",
    "// [--dry-run | --check] [--force-database]. The code is in adopt-database.lib.mjs; see its first lines.",
    `import { main } from "./${library}";`,
    "",
    "process.exitCode = await main(process.argv.slice(2));",
    "",
  ].join("\n");
}

/** Keeps the migrations' bytes as eject wrote them: their sha256 is compared with what ran on the database. */
export const GITATTRIBUTES = [
  "# The migrations are compared by sha256 with the ones that ran on the database (the readiness check and the hand-over",
  "# script): git must never convert their line endings.",
  "migrations/*.sql -text",
  "",
].join("\n");

export interface WorkflowOptions {
  /** The D1 binding the migrations run on (wrangler.jsonc's first database). */
  binding: string;
  /** Whether the folder has a package-lock.json (`--no-lockfile` leaves it out): `npm ci` and npm's cache need one. */
  lockfile: boolean;
  /** The app trusts a request header for identity (`--allow-stub-identity`): the workflow refuses to deploy it. */
  stubIdentity: boolean;
}

const WORKFLOW_ON = [
  "on:",
  "  push:",
  "    branches: [main]",
  "  workflow_dispatch:",
  "",
  "permissions:",
  "  contents: read",
  "",
  "concurrency:",
  "  group: deploy",
  "  cancel-in-progress: false",
  "",
];

/** The workflow: install, type-check, build, refuse an unset database id, check the hand-over, migrate, deploy. */
export function deployWorkflow(options: WorkflowOptions): string {
  const { binding } = options;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding)) throw new Error(`"${binding}" is not a binding name`);
  if (options.stubIdentity) {
    return [
      "# This app was ejected with --allow-stub-identity: its identity trusts a request header, so anyone could act as",
      "# anyone. It must never be deployed as it is, and this workflow only fails. Choose a brick that provides user",
      "# identity, eject again, and the real deploy workflow is written here.",
      "name: Deploy",
      "",
      ...WORKFLOW_ON,
      "jobs:",
      "  deploy:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: Refuse to deploy a header-trusting identity",
      "        run: |",
      `          echo "::error::this app was ejected with --allow-stub-identity (its identity trusts a request header); it is not deployed"`,
      "          exit 1",
      "",
    ].join("\n");
  }
  const secrets = WORKFLOW_SECRETS.map((name) => `          ${name}: \${{ secrets.${name} }}`);
  // No install scripts run: wrangler, workerd and esbuild work without them (pnpm eject:check installs the same way).
  const install = options.lockfile ? "npm ci --ignore-scripts" : "npm install --ignore-scripts --no-package-lock";
  return [
    "# Deploys this app to Cloudflare on every push to main, and by hand from the Actions tab (Run workflow, on main only).",
    "#",
    "# Before the first run:",
    "# - set database_id in wrangler.jsonc to your D1 database's id;",
    "# - add two repository secrets (Settings > Secrets and variables > Actions): CLOUDFLARE_API_TOKEN, a scoped API token",
    "#   that can edit Workers scripts and D1 on your account, and CLOUDFLARE_ACCOUNT_ID;",
    "# - set the Worker's own secrets once with `npx wrangler secret put <NAME>` (see .dev.vars.example);",
    "# - if a Tangebricks deploy migrated the database, run `npm run adopt-database -- --remote` once (README).",
    ...(options.lockfile
      ? []
      : [
          "# - this folder has no package-lock.json (ejected with --no-lockfile): run `npm install`, commit the lockfile, then",
          "#   switch the Install step to `npm ci --ignore-scripts` and add `cache: npm` to Set up Node.js.",
        ]),
    "#",
    "# The migrations are applied BEFORE the new code is deployed, so for a moment the old code runs on the new schema.",
    "# Write migrations that only add (new tables, new nullable columns); remove or rename in a later release, once no",
    "# deployed code uses the old shape.",
    "#",
    "# Only the wrangler steps see the Cloudflare secrets; installing, building and testing run without them.",
    "name: Deploy",
    "",
    ...WORKFLOW_ON,
    "jobs:",
    "  deploy:",
    "    # Deploys only from main, whether pushed or run by hand.",
    "    if: github.ref == 'refs/heads/main'",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Check out",
    `        uses: ${WORKFLOW_ACTIONS.checkout.uses} # ${WORKFLOW_ACTIONS.checkout.version}`,
    "      - name: Set up Node.js",
    `        uses: ${WORKFLOW_ACTIONS.setupNode.uses} # ${WORKFLOW_ACTIONS.setupNode.version}`,
    "        with:",
    `          node-version: "${WORKFLOW_NODE}"`,
    ...(options.lockfile ? ["          cache: npm"] : []),
    "      - name: Install",
    `        run: ${install}`,
    "      - name: Type-check",
    "        run: npm run typecheck",
    "      - name: Build",
    "        run: npm run build",
    "      # Story 4.26: a failing test stops the deploy. Runs locally in the Workers runtime, without the Cloudflare secrets.",
    "      - name: Test",
    "        run: npm test",
    "      - name: Check that wrangler.jsonc names the database",
    "        run: |",
    "          if grep -q REPLACE_AT_DEPLOY wrangler.jsonc; then",
    `            echo "::error file=wrangler.jsonc::set database_id to your D1 database's id (npx wrangler d1 create <name> prints it)"`,
    "            exit 1",
    "          fi",
    "      - name: Check that no migration hand-over is due",
    `        run: npm run adopt-database -- --remote --check --database ${binding}`,
    "        env:",
    ...secrets,
    "      - name: Apply migrations (before the deploy; they must only add)",
    `        run: npx wrangler d1 migrations apply ${binding} --remote`,
    "        env:",
    ...secrets,
    "      - name: Deploy",
    "        run: npx wrangler deploy",
    "        env:",
    ...secrets,
    "",
  ].join("\n");
}

/**
 * The security headers a Tangebricks deploy adds to every static asset in public mode (packages/deploy gate.ts
 * ASSET_SECURITY_HEADERS; a test keeps the two equal): no framing, no type sniffing, a trimmed referrer and a same-origin CSP.
 */
export const ASSET_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
};

/** The ejected app's static-asset fallback, as a module of its own. */
export function assetsModule(header: string): string {
  return [
    header,
    "// The files in public/ (the landing page and its script and styles). wrangler.jsonc sends every request to the Worker",
    "// first (`run_worker_first`); a GET or HEAD that no route of the app answers is looked up here, and served with these",
    "// security headers. A path with no file stays a 404. On Tangebricks the deploy's wrapper did this in front of the app.",
    "",
    "export interface AssetFetcher {",
    "  fetch(request: Request): Promise<Response>;",
    "}",
    "",
    `export const ASSET_SECURITY_HEADERS: Readonly<Record<string, string>> = ${JSON.stringify(ASSET_SECURITY_HEADERS, null, 2)};`,
    "",
    "/** An asset response with the security headers (a CSP the asset already carries is kept, with frame-ancestors added). */",
    "export function withAssetSecurityHeaders(response: Response): Response {",
    "  const headers = new Headers(response.headers);",
    '  const csp = headers.get("content-security-policy");',
    "  for (const [name, value] of Object.entries(ASSET_SECURITY_HEADERS)) {",
    '    if (name === "content-security-policy" && csp) {',
    "      if (!/frame-ancestors/i.test(csp)) headers.set(name, `${csp}; frame-ancestors 'none'`);",
    "    } else headers.set(name, value);",
    "  }",
    "  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });",
    "}",
    "",
    "/** The file a GET or HEAD asks for, with the security headers; undefined when there is none (the app answers 404). */",
    "export async function serveAsset(request: Request, assets: AssetFetcher | undefined): Promise<Response | undefined> {",
    '  if (!assets || (request.method !== "GET" && request.method !== "HEAD")) return undefined;',
    "  const response = await assets.fetch(request);",
    "  if (response.status === 404) return undefined;",
    "  return withAssetSecurityHeaders(response);",
    "}",
    "",
  ].join("\n");
}

/**
 * Where the fallback is wired in: right after the app is created. Hono uses its not-found handler whenever no route
 * answers, wherever it is registered, so this works for every entry shape the assembler writes (`export default app;`
 * and `export default { fetch: app.fetch, ... }`).
 */
const APP_CREATED = "\nconst app = new Hono();\n";

/** The entry with the asset fallback wired in as the app's not-found handler, or undefined when the entry has another shape. */
export function wireAssets(entry: string, binding: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(binding) || entry.split(APP_CREATED).length !== 2 || entry.includes("app.notFound(")) return undefined;
  const importLine = `import { serveAsset } from "./ejected-assets.ts";\nimport type { AssetFetcher } from "./ejected-assets.ts";\n`;
  const lastImport = entry.lastIndexOf("\nimport ");
  if (lastImport < 0 || lastImport > entry.indexOf(APP_CREATED)) return undefined;
  const afterImports = entry.indexOf("\n", lastImport + 1) + 1;
  const handler = [
    "// Ejected: a GET or HEAD no route answered is served from public/ (src/ejected-assets.ts), as Tangebricks served it.",
    `app.notFound(async (c) => (await serveAsset(c.req.raw, (c.env as { ${binding}?: AssetFetcher } | undefined)?.${binding})) ?? c.text("404 Not Found", 404));`,
    "",
  ].join("\n");
  const withImport = `${entry.slice(0, afterImports)}${importLine}${entry.slice(afterImports)}`;
  return withImport.replace(APP_CREATED, `${APP_CREATED}${handler}`);
}
