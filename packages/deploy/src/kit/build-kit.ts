import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import type { Plugin } from "esbuild";
import { REPO_ROOT, buildDemoPage, workerBuildOptions, workerResolution } from "../bundle.ts";
import { WORKFLOW_CLASS } from "../worker/graph-run.ts";
import { KIT_SCHEMA_VERSION, KitManifestSchema, canonicalJson, kitHashOf, sha256Hex } from "./manifest.ts";
import type { KitManifest, KitModule } from "./manifest.ts";
import { KIT_MANIFEST_FILE, KIT_PACK_FILE } from "./source.ts";

// Story 11.2: builds the deploy kit for one catalog version (Node, at release time in CI or locally for the CLI). One
// esbuild build with code splitting, sharing bundleWorker's options and resolution, so a kit module is what bundleWorker
// would have inlined: every package an assembled project can import is an entry, and anything several entries use (hono,
// zod, better-auth, the SDK, the runtime) is one shared chunk, never a copy. The output is deterministic: the same commit
// gives the same bytes and the same kit hash.

const slash = (path: string) => path.replace(/\\/g, "/");
const require = createRequire(import.meta.url);

export interface BuildKitOptions {
  /** A release's source tree (story 6.1): its bricks and catalog, with this repository's platform. Default: this repository. */
  brickSourceRoot?: string;
  /** Tests only: a module exporting fixtureManifests and fixtureExecutors (the proof bricks). Makes a test kit. */
  fixtureBricksModule?: string;
}

export interface BuiltKit {
  manifest: KitManifest;
  kitHash: string;
  /** The modules' bytes, concatenated at the manifest's offsets. */
  pack: Uint8Array;
}

/** The catalog a kit is built for: the repository's, or a release tree's. */
async function catalogOf(root: string): Promise<{ catalogVersion: string; bricks: Record<string, string>; source: string }> {
  const file = join(root, "packages", "assembler", "catalog.generated.ts");
  if (!existsSync(file)) throw new Error(`${root} has no packages/assembler/catalog.generated.ts: it is not a source tree of this repository`);
  // Read as data (the generated file is one JSON object after its declaration), never imported: no code is loaded from a
  // release tree, and this package keeps no computed import (C2).
  const text = readFileSync(file, "utf8");
  const declaration = "export const catalog: Catalog = ";
  const at = text.indexOf(declaration);
  if (at < 0) throw new Error(`${file} is not a generated catalog`);
  const mod = {
    catalog: JSON.parse(
      text
        .slice(at + declaration.length)
        .trim()
        .replace(/;$/, ""),
    ),
  } as {
    catalog: { catalogVersion: string; bricks: Record<string, { manifest: { version: string } }> };
  };
  const bricks = Object.fromEntries(
    Object.entries(mod.catalog.bricks)
      .map(([id, b]) => [id, b.manifest.version] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  return { catalogVersion: mod.catalog.catalogVersion, bricks, source: readFileSync(file, "utf8") };
}

/** Every bare specifier an assembled project may import: hono, the SDK, and each @tangebricks package the catalog names. */
function projectSpecifiers(catalogSource: string): string[] {
  const named = new Set<string>(["hono", "@tangebricks/sdk"]);
  for (const m of catalogSource.matchAll(/"(@tangebricks\/[a-z0-9-]+(?:\/[a-z0-9-]+)*)"/g)) named.add(m[1]!);
  return [...named].sort();
}

/**
 * An entry named by package: resolved as an assembled project's import is (from the repository root), falling back to the
 * packages that depend on it (a package only the platform uses, such as core-nodes, is not a root dependency).
 */
function packageEntryPlugin(root: string): Plugin {
  const dirs = [root, join(REPO_ROOT, "packages", "deploy"), join(REPO_ROOT, "packages", "runtime"), join(REPO_ROOT, "packages", "assembler")];
  return {
    name: "kit-package-entry",
    setup(build) {
      build.onResolve({ filter: /^kit-entry:/ }, async (args) => {
        const specifier = args.path.slice("kit-entry:".length);
        const errors = [];
        for (const resolveDir of dirs) {
          const found = await build.resolve(specifier, { kind: "entry-point", resolveDir });
          if (found.errors.length === 0) return { path: found.path };
          errors.push(...found.errors);
        }
        return { errors: errors.slice(0, 1) };
      });
    },
  };
}

export async function buildKit(options: BuildKitOptions = {}): Promise<BuiltKit> {
  const { build } = await import("esbuild");
  const sourceRoot = resolve(options.brickSourceRoot ?? REPO_ROOT);
  const catalog = await catalogOf(sourceRoot);
  const brickDirs = new Set(readdirSync(join(sourceRoot, "bricks")).filter((d) => existsSync(join(sourceRoot, "bricks", d, "src", "index.ts"))));

  const entryPoints: Record<string, string> = {};
  const specifiers: Record<string, string> = {};
  for (const specifier of projectSpecifiers(catalog.source)) {
    let out: string;
    if (specifier === "hono") out = "vendor/hono";
    else {
      const name = specifier.slice("@tangebricks/".length);
      out = brickDirs.has(name) ? `bricks/${name}` : `pkg/${name}`;
    }
    entryPoints[out] = `kit-entry:${specifier}`;
    specifiers[specifier] = `${out}.js`;
  }
  const worker = (file: string) => slash(join(REPO_ROOT, "packages", "deploy", "src", "worker", file));
  const platformEntries = {
    "platform/gate": worker("gate.ts"),
    "platform/graph-workflow": worker("graph-workflow.ts"),
    "platform/proof-routes": worker("proof-routes.ts"),
    "platform/catalog-bricks": worker("catalog-bricks.ts"),
  };
  Object.assign(entryPoints, platformEntries);
  if (options.fixtureBricksModule) entryPoints["fixtures/bricks"] = slash(resolve(options.fixtureBricksModule));

  const outdir = join(REPO_ROOT, "out", "kit-build");
  const resolution = workerResolution(options.brickSourceRoot ? { brickSourceRoot: options.brickSourceRoot } : { resolveRepoBricks: true });
  const result = await build({
    ...workerBuildOptions(),
    entryPoints,
    splitting: true,
    write: false,
    outdir,
    absWorkingDir: REPO_ROOT,
    chunkNames: "chunks/[name]-[hash]",
    metafile: true,
    ...resolution,
    plugins: [packageEntryPlugin(REPO_ROOT), ...resolution.plugins],
  });

  const outKey = (abs: string) => slash(relative(outdir, abs));
  const texts = new Map<string, Uint8Array>();
  for (const file of result.outputFiles) texts.set(outKey(file.path), file.contents);
  const metaOut = new Map(Object.entries(result.metafile.outputs).map(([path, meta]) => [outKey(resolve(REPO_ROOT, path)), meta]));

  // The demo page (served at GET /demo when the app is not public): built once, a module exporting its HTML.
  const demo = new TextEncoder().encode(`export default ${JSON.stringify(await buildDemoPage())};\n`);
  texts.set("platform/demo-html.js", demo);

  const paths = [...texts.keys()].filter((p) => p.endsWith(".js")).sort();
  const modules: KitModule[] = [];
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (const path of paths) {
    const bytes = texts.get(path)!;
    const meta = metaOut.get(path);
    const imports = (meta?.imports ?? [])
      .filter((i) => !i.external)
      .map((i) => outKey(resolve(REPO_ROOT, i.path)))
      .filter((p, i, all) => all.indexOf(p) === i)
      .sort();
    const node = (meta?.imports ?? []).some((i) => i.external && i.path.startsWith("node:"));
    modules.push({ path, sha256: await sha256Hex(bytes), offset, bytes: bytes.byteLength, imports, node });
    parts.push(bytes);
    offset += bytes.byteLength;
  }
  const pack = new Uint8Array(offset);
  let at = 0;
  for (const part of parts) {
    pack.set(part, at);
    at += part.byteLength;
  }

  const manifest = KitManifestSchema.parse({
    schema: KIT_SCHEMA_VERSION,
    catalogVersion: catalog.catalogVersion,
    esbuild: (require("esbuild/package.json") as { version: string }).version,
    sucrase: (require("sucrase/package.json") as { version: string }).version,
    minified: false,
    fixtures: Boolean(options.fixtureBricksModule),
    bricks: catalog.bricks,
    specifiers,
    platform: {
      gate: "platform/gate.js",
      graphWorkflow: "platform/graph-workflow.js",
      proofRoutes: "platform/proof-routes.js",
      catalogBricks: "platform/catalog-bricks.js",
      demoHtml: "platform/demo-html.js",
      ...(options.fixtureBricksModule ? { fixtures: "fixtures/bricks.js" } : {}),
    },
    workflowClass: WORKFLOW_CLASS,
    modules,
  });
  return { manifest, kitHash: await kitHashOf(manifest), pack };
}

/** Writes a built kit as <dir>/<kitHash>/{manifest.json,kit.pack}; returns that folder. */
export function writeKit(dir: string, kit: BuiltKit): string {
  const folder = join(dir, kit.kitHash);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, KIT_MANIFEST_FILE), canonicalJson(kit.manifest));
  writeFileSync(join(folder, KIT_PACK_FILE), kit.pack);
  return folder;
}
