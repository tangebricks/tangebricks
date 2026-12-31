import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import type { Plugin, PluginBuild } from "esbuild";
import { findDynamicEvaluation } from "@tangebricks/harness";
import { PROJECT_ENTITIES_FILE } from "./project-entities.ts";
import { IntegrationManifestSchema, PROJECT_INTEGRATIONS_FILE, formatIssues } from "@tangebricks/assembler";
import { STARTUP_LIMIT_MS, WORKER_SIZE_LIMIT_BYTES } from "@tangebricks/sdk";
import { WORKFLOW_CLASS } from "./worker/graph-run.ts";
import { assetsHashOf, checkAssets } from "./provisioner/assets.ts";
import type { AssetFile } from "./provisioner/assets.ts";
import { offersMcpOAuth, resolvePublicMode } from "./public-mode.ts";

export { PublicModeRefusedError, resolvePublicMode } from "./public-mode.ts";

export { STARTUP_LIMIT_MS, WORKER_SIZE_LIMIT_BYTES };

// Turns an assembled project into the one script that gets uploaded.
//
// The assembler's output is not touched. This step bundles it with esbuild into a single ES module and wraps it with
// the access-key gate and the demo page (src/worker/gate.ts, client/demo-entry.tsx). It is Node-side code and is part of
// the deploy clock (H10): it runs before the upload.

const repoRoot = typeof import.meta.dirname === "string" ? resolve(import.meta.dirname, "..", "..", "..") : ".";
const slash = (path: string) => path.replace(/\\/g, "/");

export interface WorkerBundle {
  /** The ES module to upload. */
  code: string;
  bytes: number;
  gzipBytes: number;
  sha256: string;
  /** How many source files went into it. */
  inputs: number;
  /** Messages from the bundler that were warnings (errors throw). */
  warnings: string[];
  /** Places in the bundle where dynamic evaluation appears, with whose file it came from where esbuild could say. Informational: see the note in the tests. */
  dynamicEvaluation: Array<{ rule: string; line: number; where: "in the Worker bundle" | "inside the demo page's own script"; text: string }>;
  limit: { bytes: number; percentUsed: number; within: boolean };
  /**
   * The compatibility flags the upload must carry for this code to run: ["nodejs_compat"] when the bundle imports a `node:*`
   * module (better-auth in core-auth imports node:crypto), otherwise none, so a project without one uploads the same metadata.
   */
  compatibilityFlags: string[];
  /** Story 3.1: whether the gate serves /api and GET /healthz without the key (the project's identity is a real guard). */
  publicMode: boolean;
  /** Story 3.1: the project's static assets (its public/ folder), served by Cloudflare in front of the Worker; absent when it has none. */
  assets?: AssetFile[];
  /** sha256 over the assets' paths, sizes and contents; part of the deploy fingerprint, so a changed page redeploys. */
  assetsHash?: string;
}

/** The identity recorded in the assembled project's project.json ("stub" when it says nothing). */
function projectIdentity(projectDir: string): string {
  const path = join(projectDir, "project.json");
  if (!existsSync(path)) return "stub";
  try {
    const identity = (JSON.parse(readFileSync(path, "utf8")) as { identity?: unknown }).identity;
    return typeof identity === "string" && identity.length > 0 ? identity : "stub";
  } catch {
    return "stub";
  }
}

/** Every file under a project's public/ folder as an asset (served at its path below public/), checked; [] when there is none. */
function readAssetsDir(dir: string): AssetFile[] {
  if (!existsSync(dir)) return [];
  const out: AssetFile[] = [];
  const walk = (folder: string) => {
    for (const name of readdirSync(folder).sort()) {
      const full = join(folder, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push({ path: `/${slash(relative(dir, full))}`, content: new Uint8Array(readFileSync(full)) });
    }
  };
  walk(dir);
  checkAssets(out);
  return out;
}

/**
 * Story 6.13: the project's imported integration manifests (project-integrations.json, written by the assembler) as a
 * JSON array literal for the deploy entry, or null when the project has none. Each manifest is checked again here.
 */
export function readProjectIntegrations(projectDir: string): string | null {
  const path = join(projectDir, PROJECT_INTEGRATIONS_FILE);
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw)) throw new Error(`${PROJECT_INTEGRATIONS_FILE} must be an array of integration manifests`);
  const manifests = raw.map((item, i) => {
    const parsed = IntegrationManifestSchema.safeParse(item);
    if (!parsed.success) throw new Error(`${PROJECT_INTEGRATIONS_FILE}[${i}] is not a valid integration manifest: ${formatIssues(parsed.error).join("; ")}`);
    return parsed.data;
  });
  return manifests.length > 0 ? JSON.stringify(manifests) : null;
}

/** A `node:*` import (static, re-export or dynamic) left in bundled code: the Worker then needs nodejs_compat. */
const NODE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']node:[a-z_/]+["']/;

/** The compatibility flags code needs at upload: ["nodejs_compat"] when it imports `node:*`, otherwise []. */
export function compatibilityFlagsFor(code: string): string[] {
  return NODE_IMPORT.test(code) ? ["nodejs_compat"] : [];
}

/** Wraps the page's script in one HTML document. A `</script` inside the script would end the tag early and let the rest run as page markup, so it is written as `<\/script`, which JavaScript reads as the same text. */
export function wrapDemoPage(script: string): string {
  const safe = script.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>tangebricks proof: credit balance</title></head><body><main id="root">Loading…</main><script>${safe}</script></body></html>`;
}

/** Where a bundle of this size stands against Cloudflare's limit. */
export function sizeLimitReport(bytes: number): WorkerBundle["limit"] {
  return { bytes: WORKER_SIZE_LIMIT_BYTES, percentUsed: Math.round((bytes / WORKER_SIZE_LIMIT_BYTES) * 10000) / 100, within: bytes <= WORKER_SIZE_LIMIT_BYTES };
}

/** The demo page: one HTML document with the credit widget's script inline. It holds no data and no key. */
export async function buildDemoPage(): Promise<string> {
  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: [join(repoRoot, "packages", "deploy", "client", "demo-entry.tsx")],
    tsconfig: join(repoRoot, "packages", "deploy", "client", "tsconfig.json"),
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    legalComments: "none",
    logLevel: "silent",
  });
  return wrapDemoPage(result.outputFiles[0]!.text);
}

/**
 * Bundles the project in `projectDir` (a folder the assembler wrote, with src/index.ts) behind the gate. Resolves every
 * import itself, so the result has none left except `cloudflare:*` and `node:*`, which the Workers runtime provides (the
 * latter under nodejs_compat, reported in `compatibilityFlags`). A bare Node builtin import (`crypto` without `node:`)
 * still makes the build fail here rather than at the upload.
 */
export interface BundleWorkerOptions {
  projectDir: string;
  demoHtml?: string;
  /** The deploy environment switch (PX_ENVIRONMENT) baked into the executors: "production" refuses placeholder executors at load. */
  environment?: string;
  /**
   * Test fixtures only: an absolute path to a module exporting `fixtureManifests` and `fixtureExecutors` (for example
   * src/worker/proof-bricks.ts for the H10/H11 protocol rehearsals), added on top of the real catalog bricks. The shipped
   * bundle never sets this, so the deployed Workflow runs only the catalog's real executors.
   */
  fixtureBricksModule?: string;
  /**
   * Resolve every @tangebricks/<brick> import to bricks/<brick>/src/index.ts in this repository, for an assembled project whose bricks
   * are not dependencies of the folder it is written to (Studio's live path enables bricks such as core-auth that the
   * repository root does not depend on). Off by default: the proof scripts keep resolving through node_modules.
   */
  resolveRepoBricks?: boolean;
  /**
   * Story 6.1: the root of another checkout of this repository (a release's source tree). Every @tangebricks/<brick> import, and
   * the catalog the deployed Workflow reads (@tangebricks/assembler/catalog), resolve to that checkout's bricks and catalog, so a
   * build is bundled with the brick sources of the release its lock names. The bricks' own dependencies (the SDK, the
   * runtime, npm packages) resolve as they do in this repository. Implies resolveRepoBricks. Intentional: a release tree
   * supplies bricks only; the platform code around them (SDK, runtime, the gate and Workflow runner) is this Studio's own.
   */
  brickSourceRoot?: string;
  /**
   * Story 3.1: serve /api and GET /healthz without the access key. Defaults to "the project's identity (project.json) is not
   * the stub". true with the stub identity is refused (PublicModeRefusedError); false keeps the gate for every request.
   */
  publicMode?: boolean;
}

function repoBrickAliases(root = repoRoot): Record<string, string> {
  const bricks = join(root, "bricks");
  if (!existsSync(bricks)) return {};
  const out: Record<string, string> = {};
  for (const dir of readdirSync(bricks)) {
    const entry = join(bricks, dir, "src", "index.ts");
    if (existsSync(entry)) out[`@tangebricks/${dir}`] = slash(entry);
  }
  return out;
}

/**
 * Story 6.15 migration note: the first-party packages were named @poc/* before they were renamed to @tangebricks/*.
 * Files assembled before the rename (a stored build promoted, rolled back to or served from a cached revision) and
 * release trees cut before it still import the old names. Every bundle resolves an @poc/<name> import, from any
 * importer, exactly as the @tangebricks/<name> import it was renamed to.
 */
const PRE_RENAME_SCOPE = "@poc/";
const NEW_SCOPE = "@tangebricks/";

function preRenamePlugin(aliases: Readonly<Record<string, string>> = {}): Plugin {
  return {
    name: "pre-rename-scope",
    setup(build: PluginBuild) {
      build.onResolve({ filter: /^@poc\// }, async (args) => {
        if (args.pluginData === "pre-rename-scope") return undefined;
        const renamed = `${NEW_SCOPE}${args.path.slice(PRE_RENAME_SCOPE.length)}`;
        const aliased = aliases[renamed];
        if (aliased) return { path: resolve(aliased) };
        const found = await build.resolve(renamed, { importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: "pre-rename-scope" });
        if (found.errors.length > 0) return { errors: found.errors };
        return { path: found.path, external: found.external, sideEffects: found.sideEffects };
      });
    },
  };
}

/** Story 6.1: the source-tree plugin (see BundleWorkerOptions.brickSourceRoot). */
function brickSourcePlugin(sourceRoot: string): Plugin {
  const root = resolve(sourceRoot);
  const bricks = repoBrickAliases(root);
  const catalogFile = join(root, "packages", "assembler", "catalog.generated.ts");
  if (!existsSync(catalogFile)) throw new Error(`${root} has no packages/assembler/catalog.generated.ts: it is not a source tree of this repository`);
  const inside = (file: string) => (resolve(file) + sep).toLowerCase().startsWith((root + sep).toLowerCase());
  return {
    name: "brick-source-root",
    setup(build: PluginBuild) {
      // A bare package name: not relative, not absolute, not a runtime module (node:*, cloudflare:*).
      build.onResolve({ filter: /^[^./\\][^:]*$/ }, async (args) => {
        if (args.pluginData === "brick-source-root") return undefined;
        const path = args.path;
        if (path === "@tangebricks/assembler/catalog") return { path: catalogFile };
        const brick = bricks[path];
        if (brick) return { path: brick };
        if (!args.importer || !inside(args.importer)) return undefined;
        // A dependency of the release's own source: resolved from the same place in this repository.
        const mirrored = join(repoRoot, relative(root, dirname(args.importer)));
        const found = await build.resolve(path, { resolveDir: mirrored, kind: args.kind, pluginData: "brick-source-root" });
        if (found.errors.length > 0) return { errors: found.errors };
        return { path: found.path, external: found.external, sideEffects: found.sideEffects };
      });
    },
  };
}

/** How bare imports resolve: the release tree's bricks, this repository's bricks, or node_modules; always with the 6.15 remap. */
export function workerResolution(options: Pick<BundleWorkerOptions, "brickSourceRoot" | "resolveRepoBricks">): {
  plugins: Plugin[];
  alias?: Record<string, string>;
} {
  if (options.brickSourceRoot) return { plugins: [preRenamePlugin(), brickSourcePlugin(options.brickSourceRoot)] };
  if (options.resolveRepoBricks) {
    const alias = repoBrickAliases();
    return { plugins: [preRenamePlugin(alias)], alias };
  }
  return { plugins: [preRenamePlugin()] };
}

/**
 * The esbuild options every Worker build shares: bundleWorker's one module, and (story 11.2) the deploy kit's split
 * modules. node:* is left as an import the Workers runtime provides under nodejs_compat (compatibilityFlags says when it
 * is needed).
 */
export function workerBuildOptions() {
  return {
    bundle: true,
    format: "esm" as const,
    platform: "browser" as const,
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*", "node:*"],
    legalComments: "none" as const,
    logLevel: "silent" as const,
  };
}

/** The repository root this module was loaded from (where bricks/ and packages/ are). */
export const REPO_ROOT = repoRoot;

export async function bundleWorker(options: BundleWorkerOptions): Promise<WorkerBundle> {
  const { build } = await import("esbuild");
  const projectDir = resolve(options.projectDir);
  if (!existsSync(join(projectDir, "src", "index.ts"))) throw new Error(`${projectDir} has no src/index.ts: assemble the project first`);
  // Story 3.1: the project's public/ folder (static assets) and whether the gate runs in public mode.
  const assets = readAssetsDir(join(projectDir, "public"));
  const publicMode = resolvePublicMode(projectIdentity(projectDir), options.publicMode, assets.length > 0);
  // The demo page is not served in public mode, so it is not built either.
  const demoHtml = options.demoHtml ?? (publicMode ? "" : await buildDemoPage());
  const gate = slash(join(repoRoot, "packages", "deploy", "src", "worker", "gate.ts"));
  const worker = (file: string) => JSON.stringify(slash(join(repoRoot, "packages", "deploy", "src", "worker", file)));
  // The Workflow and the routes run the real catalog registry and executors (story 1.1); fixtures only when a test asks.
  const fixtures = options.fixtureBricksModule ? JSON.stringify(slash(resolve(options.fixtureBricksModule))) : null;
  // Story 6.13: the project's imported integrations, written by the assembler, go into this app's Workflow registry.
  const projectIntegrations = readProjectIntegrations(projectDir);
  const hasEntities = existsSync(join(projectDir, PROJECT_ENTITIES_FILE));
  const deployOptions = [
    ...(options.environment !== undefined ? [`environment: ${JSON.stringify(options.environment)}`] : []),
    ...(projectIntegrations ? [`projectIntegrations: ${projectIntegrations}`] : []),
    ...(hasEntities ? ["entities"] : []),
    ...(fixtures ? ["fixtures: { manifests: fixtureManifests, executors: fixtureExecutors }"] : []),
  ].join(", ");
  // The Workflow class has to be a top-level export of the script under the name the upload's binding gives, so it is declared here.
  const entry = [
    `import app from "./src/index.ts";`,
    `import { createGatedWorker } from ${JSON.stringify(gate)};`,
    `import { createGraphRunner } from ${worker("graph-workflow.ts")};`,
    `import { createProofRoutes } from ${worker("proof-routes.ts")};`,
    `import { createDeployBricks } from ${worker("catalog-bricks.ts")};`,
    ...(hasEntities ? [`import entities from "./${PROJECT_ENTITIES_FILE}";`] : []),
    ...(fixtures ? [`import { fixtureExecutors, fixtureManifests } from ${fixtures};`] : []),
    `const bricks = createDeployBricks({ ${deployOptions} });`,
    `export class ${WORKFLOW_CLASS} extends createGraphRunner(bricks) {}`,
    `export default createGatedWorker({ app, demoHtml: ${JSON.stringify(demoHtml)}, extra: createProofRoutes({ registry: bricks.registry, executors: bricks.executors })${publicMode ? ", publicMode: true" : ""}${publicMode && offersMcpOAuth(readFileSync(join(projectDir, "src", "index.ts"), "utf8")) ? ", mcpOAuth: true" : ""} });`,
  ].join("\n");

  const result = await build({
    stdin: { contents: entry, resolveDir: projectDir, sourcefile: "deploy-entry.ts", loader: "ts" },
    ...workerBuildOptions(),
    write: false,
    ...workerResolution(options),
    metafile: true,
  });

  const code = result.outputFiles[0]!.text;
  const bytes = Buffer.byteLength(code, "utf8");
  return {
    code,
    bytes,
    gzipBytes: gzipSync(code).length,
    sha256: createHash("sha256").update(code).digest("hex"),
    inputs: Object.keys(result.metafile!.inputs).length,
    warnings: result.warnings.map((w) => w.text),
    dynamicEvaluation: findDynamicEvaluation(code).map((hit) => ({
      rule: hit.rule,
      line: hit.line,
      // the demo page is one long string on a single line of the bundle; a match there is in browser code, not Worker code
      where: hit.text.includes("demoHtml:") ? ("inside the demo page's own script" as const) : ("in the Worker bundle" as const),
      text: hit.text.slice(0, 100),
    })),
    limit: sizeLimitReport(bytes),
    compatibilityFlags: compatibilityFlagsFor(code),
    publicMode,
    ...(assets.length > 0 ? { assets, assetsHash: await assetsHashOf(assets) } : {}),
  };
}

export function describeBundle(bundle: WorkerBundle): string {
  const kib = (n: number) => `${(n / 1024).toFixed(1)} KiB`;
  return `worker bundle: ${kib(bundle.bytes)} (gzip ${kib(bundle.gzipBytes)}) from ${bundle.inputs} files, ${bundle.limit.percentUsed}% of the ${bundle.limit.bytes / 1024 / 1024} MiB limit, sha256 ${bundle.sha256.slice(0, 12)}`;
}
