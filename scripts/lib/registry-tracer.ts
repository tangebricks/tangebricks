// Stories 4.1 and 4.2: what `pnpm registry:check` (scripts/registry-check.ts) checks, as plain functions the offline tests
// call. Every package on the publish list (scripts/lib/publish-list.ts) is packed with pnpm (its prepack builds dist/),
// each tarball is read and checked, a staged copy with `private: false` is published to a local Verdaccio, and apps
// outside the repository install them with npm: the 4.1 tracer app (sdk, telemetry and credit-wallet, run in Miniflare,
// and what --live deploys), an app importing every export subpath of every listed package, and the app the assembler
// makes from every production-tier brick.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseLockImporters } from "../../packages/cli/src/lockfile.ts";

/** The packages the 4.1 tracer app depends on. */
export const TRACER_PACKAGES = [
  { name: "@tangebricks/sdk", dir: "packages/sdk" },
  { name: "@tangebricks/telemetry", dir: "packages/telemetry" },
  { name: "@tangebricks/credit-wallet", dir: "bricks/credit-wallet" },
] as const;
export type TracerPackage = (typeof TRACER_PACKAGES)[number]["name"];
/** The tracer app's @tangebricks dependencies, by name. */
export const TRACER_PACKAGE_NAMES: readonly string[] = TRACER_PACKAGES.map((p) => p.name);

/** The tracer app's Worker name in a dry run (the live drill renames it to this run's prefix). */
const TRACER_WORKER = "tangebricks-registry-tracer";
/** Its D1 binding's database name and the placeholder id a local run keys the database on. */
export const TRACER_DATABASE = "tangebricks-registry-tracer";
export const TRACER_LOCAL_DATABASE_ID = "00000000-0000-4000-8000-000000000041";
const TRACER_COMPATIBILITY_DATE = "2026-10-01";
/** The Worker secret the tracer app's bearer check compares against. */
export const TRACER_SECRET_NAME = "TRACER_SECRET";

/** Whether `path` is `folder` or inside it. */
export function isInside(path: string, folder: string): boolean {
  const rel = relative(folder, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The files of a gzipped tarball (as `pnpm pack` writes it), by path with the leading `package/` removed. Reads ustar
 * headers (name and prefix) and pax `path` records; directories and links are skipped (a package tarball has neither).
 */
export function readTarball(gz: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(gz);
  const files = new Map<string, Buffer>();
  const text = (from: number, length: number) => {
    const raw = tar.subarray(from, from + length);
    const end = raw.indexOf(0);
    return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
  };
  let offset = 0;
  let paxPath: string | undefined;
  while (offset + 512 <= tar.length) {
    if (tar.subarray(offset, offset + 512).every((b) => b === 0)) break;
    const size = parseInt(text(offset + 124, 12).trim() || "0", 8);
    const type = text(offset + 156, 1) || "0";
    const prefix = text(offset + 345, 155);
    const name = prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (type === "x") {
      const match = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
      paxPath = match?.[1];
    } else if (type === "0" || type === "\0") {
      const path = (paxPath ?? name).replace(/^package\//, "");
      files.set(path, Buffer.from(body));
      paxPath = undefined;
    } else paxPath = undefined;
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

export interface PackedManifest {
  name?: string;
  version?: string;
  private?: boolean;
  exports?: unknown;
  bin?: string | Record<string, string>;
  types?: string;
  main?: string;
  module?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  [key: string]: unknown;
}

/** Every file path a manifest's entry points name (exports at any depth, types, main, module), as written. */
function entryTargets(manifest: PackedManifest): string[] {
  const out: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string") out.push(value);
    else if (value && typeof value === "object") for (const inner of Object.values(value)) visit(inner);
  };
  visit(manifest.exports);
  for (const key of ["types", "main", "module"] as const) if (typeof manifest[key] === "string") out.push(manifest[key]);
  return out;
}

const RAW_TS = /\.[cm]?tsx?$/;
const DECLARATION = /\.d\.[cm]?ts$/;
/**
 * A relative import or export of a `.ts` file left in emitted JavaScript (the build did not rewrite it): a statement at
 * the start of a line (or the `} from` closing a multi-line one), or a dynamic import. Code that only writes such an
 * import into a string (the assembler and the eject generate source) starts its line with something else.
 */
const TS_SPECIFIER_IN_JS =
  /^\s*(?:(?:import|export)\b[^\n]*?\bfrom\s*|\}\s*from\s*|import\s*)["']\.{1,2}\/[^"'\n]+\.[cm]?tsx?["']|\bimport\s*\(\s*["']\.{1,2}\/[^"'\n]+\.[cm]?tsx?["']\s*\)/m;
/** The licence every published package carries. */
const PUBLISHED_LICENSE = "Apache-2.0";
/** Files every published tarball carries beside package.json. */
const REQUIRED_FILES = ["README.md", "LICENSE", "NOTICE"];

/** The app templates npm create copies out: their test/ folder is the created app's own tests (story 4.26), so it ships. */
const CREATE_APP_TEMPLATE = /^dist\/templates\/[^/]+\//;

/**
 * Why a path must not be in a published tarball, or undefined when it may be. In `@tangebricks/create`'s app templates
 * test folders and test files are allowed (they are the created app's tests); every other rule still applies there.
 */
export function junkReason(path: string, packageName?: string): string | undefined {
  const segments = path.split("/");
  const folders = segments.slice(0, -1);
  const base = segments.at(-1) ?? path;
  const appTemplate = packageName === "@tangebricks/create" && CREATE_APP_TEMPLATE.test(path);
  if (!appTemplate && folders.some((s) => s === "test" || s === "tests" || s === "__tests__")) return "a test folder";
  if (folders.some((s) => s === "fixtures" || s === "__fixtures__")) return "a fixtures folder";
  if (!appTemplate && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(base)) return "a test file";
  if (base.endsWith(".map")) return "a source map";
  if (/^\.env(?:\..*)?$/.test(base) || base === ".dev.vars") return "an environment file";
  return undefined;
}

/** Credential shapes no published file may contain. */
const SECRET_SHAPES: ReadonlyArray<{ kind: string; pattern: RegExp }> = [
  { kind: "npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { kind: "GitHub token", pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { kind: "GitHub token", pattern: /\bgithub_pat_[A-Za-z0-9_]{50,}\b/ },
  { kind: "Cloudflare API token", pattern: /\bcf(?:ut|at|k)_[A-Za-z0-9_-]{40,}/ },
  { kind: "Cloudflare API token", pattern: /\b(?:CLOUDFLARE_API_TOKEN|CF_API_TOKEN)["']?\s*[=:]\s*["']?[A-Za-z0-9_-]{40}\b/ },
  { kind: "Cloudflare API key", pattern: /\b(?:CLOUDFLARE_API_KEY|CF_API_KEY|X-Auth-Key)["']?\s*[=:,]\s*["']?[0-9a-f]{37}\b/i },
  { kind: "private key", pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40,}/ },
];

/** The credential shapes a text contains, by kind. */
export function secretShapesIn(text: string): string[] {
  return [...new Set(SECRET_SHAPES.filter((s) => s.pattern.test(text)).map((s) => s.kind))];
}

/**
 * Problems with one packed tarball (stories 4.1 and 4.2):
 * - the named package, still `private: true` (the repository copy never becomes publishable; only the staged copy is
 *   flipped), with no `workspace:` version in its dependencies or (story 4.5) its peerDependencies;
 * - every `exports` subpath is `{ types, default }`: `default` built output under dist/ (JavaScript, or JSON for a JSON
 *   subpath, which needs no `types`), `types` a `.d.ts` under dist/, both in the tarball; a subpath still on TypeScript
 *   source fails naming it (SUBPATH_RAW_TS). Every `bin` is built JavaScript under dist/, and no built file imports a
 *   `.ts` file;
 * - nothing that must not ship: test folders and files, fixtures, source maps, environment files, credential-shaped
 *   strings (JUNK_IN_TARBALL);
 * - publish metadata: `publishConfig.access` public, `repository`, the Apache-2.0 licence, `files`, README, LICENSE and
 *   NOTICE.
 */
export function tarballProblems(name: string, files: Map<string, Buffer>): string[] {
  const raw = files.get("package.json");
  if (!raw) return [`${name}: the tarball has no package.json`];
  const manifest = JSON.parse(raw.toString("utf8")) as PackedManifest;
  const problems: string[] = [];
  if (manifest.name !== name) problems.push(`${name}: the tarball is ${String(manifest.name)}`);
  if (manifest.private !== true) problems.push(`${name}: the packed package.json is not "private": true (the repository copy must stay private)`);
  if (JSON.stringify(manifest.dependencies ?? {}).includes("workspace:")) problems.push(`${name}: a dependency still says workspace:`);
  if (JSON.stringify(manifest.peerDependencies ?? {}).includes("workspace:")) problems.push(`${name}: a peer dependency still says workspace:`);

  const inTarball = (target: string) => files.has(target.replace(/^\.\//, ""));
  const exportsMap = manifest.exports && typeof manifest.exports === "object" ? (manifest.exports as Record<string, unknown>) : undefined;
  if (!exportsMap?.["."]) problems.push(`${name}: exports["."] is not { types, default } (the tarball's exports come from publishConfig)`);
  for (const [subpath, entry] of Object.entries(exportsMap ?? {})) {
    const where = `exports["${subpath}"]`;
    const target = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : { default: entry };
    const { default: def, types } = target;
    if (typeof def !== "string") {
      problems.push(`${name}: ${where} is not { types, default } (the tarball's exports come from publishConfig)`);
      continue;
    }
    if (RAW_TS.test(def) && !DECLARATION.test(def)) {
      problems.push(`${name}: ${where} points at TypeScript source (${def}), not built output`);
      continue;
    }
    const json = def.endsWith(".json");
    if (typeof types !== "string" && !json) problems.push(`${name}: ${where} is not { types, default } (the tarball's exports come from publishConfig)`);
    if (!/^(\.\/)?dist\/.+\.(?:js|json)$/.test(def)) problems.push(`${name}: ${where}.default (${def}) is not a dist/*.js or dist/*.json file`);
    else if (!inTarball(def)) problems.push(`${name}: ${where}.default (${def}) is not in the tarball (dist/ was not built before pack)`);
    if (typeof types === "string") {
      if (!/^(\.\/)?dist\/.+\.d\.ts$/.test(types)) problems.push(`${name}: ${where}.types (${types}) is not a dist/*.d.ts file`);
      else if (!inTarball(types)) problems.push(`${name}: ${where}.types (${types}) is not in the tarball`);
    }
  }
  if (typeof manifest.types !== "string") problems.push(`${name}: the packed package.json has no "types"`);
  else if (!/^(\.\/)?dist\/.+\.d\.ts$/.test(manifest.types)) problems.push(`${name}: "types" (${manifest.types}) is not a dist/*.d.ts file`);
  else if (!inTarball(manifest.types)) problems.push(`${name}: "types" (${manifest.types}) is not in the tarball`);
  const bins = typeof manifest.bin === "string" ? { [name]: manifest.bin } : (manifest.bin ?? {});
  for (const [command, target] of Object.entries(bins)) {
    if (RAW_TS.test(target)) problems.push(`${name}: bin "${command}" points at TypeScript source (${target}), not built output`);
    else if (!/^(\.\/)?dist\/.+\.js$/.test(target)) problems.push(`${name}: bin "${command}" (${target}) is not a dist/*.js file`);
    else if (!inTarball(target)) problems.push(`${name}: bin "${command}" (${target}) is not in the tarball`);
  }
  for (const key of ["main", "module"] as const) {
    const target = manifest[key];
    if (typeof target === "string" && (RAW_TS.test(target) || !target.replace(/^\.\//, "").startsWith("dist/") || !inTarball(target)))
      problems.push(`${name}: "${key}" (${target}) is not built output in the tarball`);
  }

  for (const [path, bytes] of files) {
    const text = bytes.toString("latin1");
    if (path.startsWith("dist/") && path.endsWith(".js") && TS_SPECIFIER_IN_JS.test(text))
      problems.push(`${name}: ${path} imports a .ts file (the build did not rewrite its import specifiers)`);
    const junk = junkReason(path, name);
    if (junk) problems.push(`${name}: ${path} must not be in the tarball (${junk})`);
    for (const kind of secretShapesIn(text)) problems.push(`${name}: ${path} contains a ${kind}-shaped string`);
  }

  const publishConfig = manifest.publishConfig as { access?: unknown } | undefined;
  if (publishConfig?.access !== "public") problems.push(`${name}: publishConfig.access is not "public"`);
  const repository = manifest.repository as { url?: unknown } | string | undefined;
  if (!repository || (typeof repository === "object" && typeof repository.url !== "string"))
    problems.push(`${name}: the packed package.json has no repository`);
  if (manifest.license !== PUBLISHED_LICENSE) problems.push(`${name}: the licence is ${String(manifest.license)}, not ${PUBLISHED_LICENSE}`);
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) problems.push(`${name}: the packed package.json has no "files" list`);
  for (const file of REQUIRED_FILES) if (!files.has(file)) problems.push(`${name}: the tarball has no ${file}`);
  return problems;
}

/**
 * The staged copy's manifest: the packed one with `private: false` (the repo's own stays private) and, story 4.5, no
 * `devDependencies` (consumers never install them, so they never decide whether a published version changed).
 */
export function stagedManifest(manifest: PackedManifest): PackedManifest {
  const { devDependencies: _dev, ...rest } = manifest;
  return { ...rest, private: false };
}

/** Refuses any registry that is not this machine's loopback address: the tracer never publishes anywhere else. */
export function assertLocalRegistry(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port)
    throw new Error(`refusing to publish to ${url}: only the local registry (http://127.0.0.1:<port>/) is allowed`);
}

/**
 * Verdaccio's configuration (JSON is valid YAML): storage in the run's temp folder, `@tangebricks/*` served only from what
 * is published to it (no uplink, so the real registry is never consulted for that scope), everything else proxied to
 * npmjs. Publishing needs the run's own user; the web UI is off.
 */
export function verdaccioConfig(paths: { storage: string; htpasswd: string }): Record<string, unknown> {
  const slash = (p: string) => p.split("\\").join("/");
  return {
    storage: slash(paths.storage),
    auth: { htpasswd: { file: slash(paths.htpasswd), max_users: 1 } },
    uplinks: { npmjs: { url: "https://registry.npmjs.org/", timeout: "60s", max_fails: 4 } },
    packages: {
      "@tangebricks/*": { access: "$all", publish: "$authenticated", unpublish: "$authenticated" },
      "**": { access: "$all", publish: "$authenticated", proxy: "npmjs" },
    },
    web: { enable: false },
    log: { type: "stdout", format: "pretty", level: "warn" },
  };
}

/** The exact third-party versions the tracer app pins, read from pnpm-lock.yaml (the repo root's own resolutions). */
export function lockPins(lockText: string, deps: readonly string[]): { pins: Record<string, string>; problems: string[] } {
  const root = parseLockImporters(lockText).get(".") ?? new Map<string, string>();
  const pins: Record<string, string> = {};
  const problems: string[] = [];
  for (const dep of deps) {
    const version = root.get(dep);
    if (version) pins[dep] = version;
    else problems.push(`no exact version of "${dep}" at the root of pnpm-lock.yaml`);
  }
  return { pins, problems };
}

/** The tracer app's src/index.ts: telemetry, sdk and credit-wallet, every route behind the run's bearer secret. */
export const TRACER_APP_SOURCE = `// Story 4.1's registry tracer: a Worker outside the Tangebricks repository using three packages installed from a
// registry. Every route sits behind a bearer secret (the ${TRACER_SECRET_NAME} Worker secret); with no secret set, every
// request is refused.
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { createFakeGateway, createWalletRoutes } from "@tangebricks/credit-wallet";
import type { WalletEnv } from "@tangebricks/credit-wallet";
import { fromMilli } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { REDACTED_PLACEHOLDER, redactTelemetryString } from "@tangebricks/telemetry";

interface TracerEnv {
  Bindings: { DB: D1Like; ${TRACER_SECRET_NAME}?: string };
  Variables: WalletEnv["Variables"];
}

/** Equal-length comparison that does not stop at the first difference. */
function sameSecret(given: string, expected: string): boolean {
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

const bearerSecret: MiddlewareHandler<TracerEnv> = async (c, next) => {
  const expected = c.env.${TRACER_SECRET_NAME} ?? "";
  const header = c.req.header("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (expected.length < 32 || !sameSecret(given, expected)) return c.json({ error: "Unauthorized" }, 401);
  c.set("user", { uid: "registry-tracer" });
  c.set("workspace", { id: "registry-tracer", role: "owner", suspended: false });
  await next();
};

const app = new Hono<TracerEnv>();
app.use("*", bearerSecret);
// One value from each package's built JavaScript, so a broken dist/ fails here.
app.get("/v1/tracer", (c) =>
  c.json({ sdk: fromMilli(1500), telemetry: redactTelemetryString("Authorization: Bearer abcdefghijklmnop"), placeholder: REDACTED_PLACEHOLDER }),
);
// No payment is ever made: the payment routes have no currency, so they answer NOT_CONFIGURED.
app.route("/v1", createWalletRoutes({ gateway: createFakeGateway() }));

export default app;
`;

/** The tracer app's files (no .npmrc: it names the run's registry port). `versions` are the published packages' versions. */
export function tracerAppFiles(input: {
  versions: Record<TracerPackage, string>;
  pins: { hono: string; typescript: string };
  wrangler: string;
  workersTypes: string;
}): Record<string, string> {
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  return {
    "package.json": json({
      name: "registry-tracer-app",
      version: "0.0.0",
      private: true,
      type: "module",
      dependencies: {
        "@tangebricks/credit-wallet": input.versions["@tangebricks/credit-wallet"],
        "@tangebricks/sdk": input.versions["@tangebricks/sdk"],
        "@tangebricks/telemetry": input.versions["@tangebricks/telemetry"],
        hono: input.pins.hono,
      },
      devDependencies: {
        "@cloudflare/workers-types": input.workersTypes,
        typescript: input.pins.typescript,
        wrangler: input.wrangler,
      },
    }),
    "tsconfig.json": json({
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023"],
        module: "ESNext",
        moduleResolution: "Bundler",
        types: ["@cloudflare/workers-types"],
        strict: true,
        noUncheckedIndexedAccess: true,
        verbatimModuleSyntax: true,
        // The installed packages' .d.ts files are checked too: they are what this tracer is about.
        skipLibCheck: false,
        noEmit: true,
      },
      include: ["src"],
    }),
    "wrangler.jsonc": wranglerConfig({ worker: TRACER_WORKER, databaseName: TRACER_DATABASE, databaseId: TRACER_LOCAL_DATABASE_ID }),
    "src/index.ts": TRACER_APP_SOURCE,
  };
}

/** The tracer app's wrangler.jsonc: one D1 binding (DB) with the credit-wallet migrations, a workers.dev address. */
export function wranglerConfig(target: { worker: string; databaseName: string; databaseId: string }): string {
  return `${JSON.stringify(
    {
      name: target.worker,
      main: "src/index.ts",
      compatibility_date: TRACER_COMPATIBILITY_DATE,
      workers_dev: true,
      d1_databases: [{ binding: "DB", database_name: target.databaseName, database_id: target.databaseId, migrations_dir: "migrations" }],
    },
    null,
    2,
  )}\n`;
}

/** Every package folder under a node_modules folder, at any depth (scoped ones as `@scope/name`). */
function installedPackages(modules: string): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  const visit = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith(".")) continue;
      const full = join(dir, entry);
      if (entry.startsWith("@") && lstatSync(full).isDirectory()) {
        for (const inner of readdirSync(full)) {
          out.push({ name: `${entry}/${inner}`, path: join(full, inner) });
          if (!lstatSync(join(full, inner)).isSymbolicLink()) visit(join(full, inner, "node_modules"));
        }
      } else {
        out.push({ name: entry, path: full });
        if (!lstatSync(full).isSymbolicLink()) visit(join(full, "node_modules"));
      }
    }
  };
  visit(modules);
  return out;
}

/**
 * Problems with what npm installed: any package resolving into the repository, a @tangebricks/* package that is not a
 * real folder in the app's own node_modules, one that is not on the publish list, a second copy of one, an installed
 * manifest whose entry points are TypeScript source, or one of `required` (the app's own dependencies) missing.
 */
export function installProblems(folder: string, repo: string, published: readonly string[], required: readonly string[]): string[] {
  const modules = join(folder, "node_modules");
  if (!existsSync(modules)) return ["npm left no node_modules"];
  const problems: string[] = [];
  const expected = new Set<string>(published);
  const seen = new Map<string, number>();
  for (const { name, path } of installedPackages(modules)) {
    const real = realpathSync(path);
    const shown = relative(folder, path).split("\\").join("/");
    if (isInside(real, repo)) problems.push(`${shown} resolves into the repository (${real})`);
    if (!name.startsWith("@tangebricks/")) continue;
    seen.set(name, (seen.get(name) ?? 0) + 1);
    if (!expected.has(name)) problems.push(`${shown}: ${name} is not on the publish list`);
    if (lstatSync(path).isSymbolicLink() || !isInside(real, modules)) problems.push(`${shown} is a link, not an installed copy (${real})`);
    const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8")) as PackedManifest;
    if (manifest.private !== false) problems.push(`${shown}: the installed package.json is not the staged copy (private is ${String(manifest.private)})`);
    for (const target of entryTargets(manifest))
      if (RAW_TS.test(target) && !DECLARATION.test(target)) problems.push(`${shown}: exports point at TypeScript source (${target})`);
  }
  for (const name of required) if (!seen.has(name)) problems.push(`${name} was not installed`);
  for (const [name, count] of seen) if (count > 1) problems.push(`${name} is installed ${count} times`);
  return problems;
}

/**
 * Problems with wrangler's metafile: an input outside the app folder or inside the repository, or a @tangebricks input
 * that is not built output under node_modules/@tangebricks/<name>/dist/. Each of `required` must be among the inputs.
 */
export function metafileProblems(meta: { inputs?: Record<string, unknown> }, folder: string, repo: string, required: readonly string[]): string[] {
  const problems: string[] = [];
  const bundled = new Set<string>();
  for (const input of Object.keys(meta.inputs ?? {})) {
    const abs = resolve(folder, input);
    const shown = input.split("\\").join("/");
    if (!isInside(abs, folder)) problems.push(`the build read ${shown}, outside the app folder`);
    else if (isInside(abs, repo)) problems.push(`the build read ${shown}, inside the repository`);
    const first = /(?:^|\/)node_modules\/(@tangebricks\/[^/]+)\/(.*)$/.exec(shown);
    if (!first) continue;
    if (!/^dist\/.+\.(?:js|json)$/.test(first[2]!)) problems.push(`the build read ${shown}, not a dist/*.js or dist/*.json file`);
    else bundled.add(first[1]!);
  }
  for (const name of required) if (!bundled.has(name)) problems.push(`the build read nothing of ${name}'s dist/`);
  return problems;
}

/**
 * Story 4.5: the @tangebricks packages the app's own code under src/ imports, sorted. An app also pins first-party peers
 * it never imports (one copy for the packages that need them); only what it imports must show in the build.
 */
export function appImports(folder: string): string[] {
  const found = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name))
        for (const m of readFileSync(full, "utf8").matchAll(/["'](@tangebricks\/[a-z0-9-]+)(?:\/[^"']*)?["']/g)) found.add(m[1]!);
    }
  };
  if (existsSync(join(folder, "src"))) walk(join(folder, "src"));
  return [...found].sort();
}

/** Reads the credit-wallet migrations the installed package ships, by file name in order. */
export function shippedMigrations(folder: string): Array<{ name: string; sql: string }> {
  const dir = join(folder, "node_modules", "@tangebricks", "credit-wallet", "migrations");
  const manifest = JSON.parse(readFileSync(join(folder, "node_modules", "@tangebricks", "credit-wallet", "brick.manifest.json"), "utf8")) as {
    migrations?: string[];
  };
  return (manifest.migrations ?? []).map((rel) => {
    const name = rel.split("/").pop()!;
    return { name, sql: readFileSync(join(dir, name), "utf8") };
  });
}

/** One published package as the apps see it: its version and every export subpath (a JSON subpath is imported as JSON). */
export interface PublishedExports {
  name: string;
  version: string;
  subpaths: Array<{ subpath: string; json: boolean }>;
}

/** A published package's exports, read from its packed manifest. */
export function publishedExports(manifest: PackedManifest): PublishedExports {
  const map = manifest.exports && typeof manifest.exports === "object" ? (manifest.exports as Record<string, unknown>) : {};
  const subpaths = Object.entries(map).map(([subpath, entry]) => {
    const def = entry && typeof entry === "object" ? (entry as { default?: unknown }).default : entry;
    return { subpath, json: typeof def === "string" && def.endsWith(".json") };
  });
  return { name: String(manifest.name), version: String(manifest.version), subpaths };
}

/** The specifier an app imports a package's subpath by. */
function subpathSpecifier(name: string, subpath: string): string {
  return subpath === "." ? name : `${name}/${subpath.replace(/^\.\//, "")}`;
}

/** The exact third-party versions the all-exports app pins (from pnpm-lock.yaml's root importer). */
export const ALL_EXPORTS_PINS = ["typescript", "@types/node", "@types/react", "react"] as const;

/**
 * The all-exports app's src/index.ts: one import of every export subpath of every published package, each kept in a
 * module map so nothing is elided. A JSON subpath is a default import.
 */
export function allExportsAppSource(packages: readonly PublishedExports[]): string {
  const lines = [
    "// Story 4.2: every export subpath of every published @tangebricks package, imported from the installed packages and",
    "// type-checked strictly (their .d.ts files included).",
  ];
  const entries: string[] = [];
  let i = 0;
  for (const pkg of packages)
    for (const { subpath, json } of pkg.subpaths) {
      const spec = subpathSpecifier(pkg.name, subpath);
      lines.push(json ? `import m${i} from "${spec}";` : `import * as m${i} from "${spec}";`);
      entries.push(`  ${JSON.stringify(spec)}: m${i},`);
      i++;
    }
  return `${lines.join("\n")}\n\nexport const modules: Record<string, unknown> = {\n${entries.join("\n")}\n};\n`;
}

/**
 * A declaration the apps add for a third-party module their dependencies' own .d.ts files import but nobody installs:
 * better-auth's option types (core-auth's dependency) import Bun's SQLite driver. Declaring it keeps `skipLibCheck: false`,
 * so every installed @tangebricks .d.ts file is still checked.
 */
const THIRD_PARTY_DECLARATIONS = `// Story 4.2: better-auth's declarations import Bun's SQLite driver types, which a Workers app does not install.
declare module "bun:sqlite" {
  export class Database {}
}
`;

/** The all-exports app's files: every published package at its published version, plus react (integration-connections' client peer). */
export function allExportsAppFiles(input: {
  packages: readonly PublishedExports[];
  pins: Record<(typeof ALL_EXPORTS_PINS)[number], string>;
}): Record<string, string> {
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  return {
    "package.json": json({
      name: "registry-all-exports-app",
      version: "0.0.0",
      private: true,
      type: "module",
      dependencies: {
        ...Object.fromEntries([...input.packages].sort((a, b) => (a.name < b.name ? -1 : 1)).map((p) => [p.name, p.version])),
        react: input.pins.react,
      },
      devDependencies: { "@types/node": input.pins["@types/node"], "@types/react": input.pins["@types/react"], typescript: input.pins.typescript },
    }),
    "tsconfig.json": json({
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023", "DOM", "DOM.Iterable"],
        module: "ESNext",
        moduleResolution: "Bundler",
        types: ["node"],
        strict: true,
        noUncheckedIndexedAccess: true,
        verbatimModuleSyntax: true,
        resolveJsonModule: true,
        // The installed packages' .d.ts files are checked too: they are what this app is about.
        skipLibCheck: false,
        noEmit: true,
      },
      include: ["src"],
    }),
    "src/index.ts": allExportsAppSource(input.packages),
    "src/third-party.d.ts": THIRD_PARTY_DECLARATIONS,
  };
}

/** Story 4.5: each packed package's first-party `dependencies` and `peerDependencies`, by name (productionAppFiles' `needs`). */
export function firstPartyNeeds(packages: ReadonlyArray<{ name: string; manifest: PackedManifest }>): Record<string, { deps: string[]; peers: string[] }> {
  const firstParty = (deps: Record<string, string> | undefined) =>
    Object.keys(deps ?? {})
      .filter((d) => d.startsWith("@tangebricks/"))
      .sort();
  return Object.fromEntries(packages.map((p) => [p.name, { deps: firstParty(p.manifest.dependencies), peers: firstParty(p.manifest.peerDependencies) }]));
}

/** The production-bricks app's project name (and Worker name in a dry run). */
const PRODUCTION_APP = "registry-production-bricks";

/** The production-tier brick ids, sorted. */
export function productionBricks(tiers: ReadonlyArray<{ id: string; tier: string }>): string[] {
  return tiers
    .filter((t) => t.tier === "production")
    .map((t) => t.id)
    .sort();
}

/**
 * The blueprint of an app with every production-tier brick, for the assembler. core-auth is the identity on its "paid"
 * profile (the "free" one signs in by emailed code and needs a beta-tier email sender); one entity gives
 * dynamic-entities a route.
 */
export function productionBlueprint(tiers: ReadonlyArray<{ id: string; tier: string }>): Record<string, unknown> {
  const ids = productionBricks(tiers);
  return {
    project: PRODUCTION_APP,
    ...(ids.includes("core-auth") ? { identity: "core-auth" } : {}),
    bricks: ids.map((id) => (id === "core-auth" ? { id, config: { authProfile: "paid" } } : id)),
    entities: [{ name: "notes", fields: [{ name: "title", type: "text", required: true }] }],
  };
}

/**
 * The production-bricks app's files: what the assembler wrote, with its `workspace:*` dependencies replaced by the
 * published versions, the build tools pinned, and a strict tsconfig. A dependency with no published version is a problem.
 * Story 4.5: every first-party peer of those packages (`peers`: each package's @tangebricks peerDependencies), followed
 * through peers and dependencies to the end, is pinned too at its published version, as eject pins them.
 */
export function productionAppFiles(input: {
  assembled: Record<string, string>;
  versions: Record<string, string>;
  /** Each published package's first-party dependencies and peers: what it needs (`deps`) and what the app must own (`peers`). */
  needs?: Record<string, { deps: readonly string[]; peers: readonly string[] }>;
  pins: { typescript: string };
  wrangler: string;
  workersTypes: string;
}): { files: Record<string, string>; problems: string[] } {
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const problems: string[] = [];
  const assembledPackage = JSON.parse(input.assembled["package.json"] ?? "{}") as { dependencies?: Record<string, string> };
  const dependencies: Record<string, string> = {};
  for (const [dep, spec] of Object.entries(assembledPackage.dependencies ?? {})) {
    if (!spec.startsWith("workspace:")) dependencies[dep] = spec;
    else if (input.versions[dep]) dependencies[dep] = input.versions[dep];
    else problems.push(`the assembled app depends on ${dep}, which is not on the publish list`);
  }
  const seen = new Set<string>();
  const queue = Object.keys(dependencies).filter((d) => d.startsWith("@tangebricks/"));
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const need = input.needs?.[name];
    for (const peer of need?.peers ?? []) {
      queue.push(peer);
      if (dependencies[peer] !== undefined) continue;
      if (input.versions[peer]) dependencies[peer] = input.versions[peer];
      else problems.push(`${name} names ${peer} as a peer, which is not on the publish list`);
    }
    queue.push(...(need?.deps ?? []));
  }
  const files: Record<string, string> = { ...input.assembled };
  files["package.json"] = json({
    name: PRODUCTION_APP,
    version: "0.0.0",
    private: true,
    type: "module",
    dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    devDependencies: { "@cloudflare/workers-types": input.workersTypes, typescript: input.pins.typescript, wrangler: input.wrangler },
  });
  files["tsconfig.json"] = json({
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2023"],
      module: "ESNext",
      moduleResolution: "Bundler",
      types: ["@cloudflare/workers-types"],
      strict: true,
      noEmit: true,
      // As an ejected app's tsconfig: the app's own code is checked strictly against the installed declarations, and the
      // declarations themselves are not (better-auth's need Node and DOM types a Workers app does not load). The
      // all-exports app checks every installed @tangebricks .d.ts file with skipLibCheck off.
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      resolveJsonModule: true,
      verbatimModuleSyntax: true,
    },
    include: ["src"],
  });
  return { files, problems };
}
