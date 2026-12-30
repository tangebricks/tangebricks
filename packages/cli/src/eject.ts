// `tangebricks eject`: an assembled app as a self-contained folder its owner can keep, edit, build and deploy with plain
// tooling, with no dependency on this repository. Generic: it knows no brick by name. The app's code is followed import
// by import from the generated sources into this repository's first-party packages. Story 4.3: by default (registry
// mode) the app depends on the published @tangebricks/* packages it imports directly, at their versions, installed from
// npm like any other package; `--vendor` copies what the code reaches into vendor/ as TypeScript source instead.
import { homedir } from "node:os";
import { posix, resolve, sep } from "node:path";
import { GENERATED_FILE_HEADERS, assemble, entityApiContextOf, reservedRouteNames, secretDeclarations } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { SOURCE_FILE, escapes, exportTarget, importSpecifiers, isRelative, isRuntimeModule, packageNameOf, resolveRelative } from "./imports.ts";
import { isExactVersion } from "./lockfile.ts";
import type { LockVersions } from "./lockfile.ts";
import { envReads, repositorySource } from "./first-party.ts";
import type { FirstPartyPackage, FirstPartySource, PackageJson } from "./first-party.ts";
import { FIRST_PARTY_SCOPE, VENDOR_DIR, checkEjectedFiles, pathSpellings } from "./self-check.ts";
import { AGENTS_FILE, CLAUDE_FILE, CLAUDE_MD, agentsMd, publishedOrNone } from "./agents-md.ts";
import { appTestFiles, withTestScript } from "./app-tests.ts";
import { API_TYPES, apiTypes } from "./api-client.ts";
import { emailProviderNote } from "./email-settings.ts";
import {
  ADD_ENTITY_LIBRARY,
  ADD_ENTITY_SCRIPT,
  ADOPT_LIBRARY,
  ADOPT_SCRIPT,
  ASSETS_MODULE,
  DEPLOY_WORKFLOW,
  GITATTRIBUTES,
  addEntityCommand,
  addEntityLibrary,
  adoptCommand,
  adoptLibrary,
  assetsModule,
  clientFiles,
  deployWorkflow,
  wireAssets,
  withClientScripts,
} from "./ejected-files.ts";

/** The wrangler the ejected app builds and deploys with. Not in this repository's lockfile (the repo deploys through its own client), so pinned here. */
export const WRANGLER_VERSION = "4.162.0";
/** The Workers types the ejected app type-checks against (the runtime that wrangler ships), pinned. */
export const WORKERS_TYPES_VERSION = "5.20261113.1";
/** Story 6.10: Node's types, added (at the repository's locked version) when the ejected code imports `node:*`. */
const NODE_TYPES = "@types/node";
/** The table `wrangler d1 migrations apply` records applied migrations in; written into the ejected wrangler.jsonc. */
export const WRANGLER_MIGRATIONS_TABLE = "d1_migrations";
/** The file that marks a folder as written by eject; `--force` overwrites only such a folder. */
export const EJECT_MARKER = ".tangebricks-eject.json";
/** A package's own notices and docs, copied with its sources when present. */
const PACKAGE_META = ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE"];
/** Browser assets of the app, served as they are: never followed as Worker code. */
const ASSET_DIR = "public/";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** The placeholder the assembler leaves for the D1 database id; the owner fills it in. */
const DATABASE_ID_PLACEHOLDER = "REPLACE_AT_DEPLOY";
/**
 * The access key a Tangebricks deploy binds and checks in front of the Worker. An ejected app has no such gate; the code
 * may still read the key (a route that opens to it, such as an outbox read), so it is listed as an optional secret.
 */
const ACCESS_KEY_SETTING = "POC_ACCESS_KEY";

/**
 * Story 4.5: every first-party package named in a `peerDependencies` of `roots` or of any first-party package they reach
 * through `dependencies` and `peerDependencies`, followed to the end; sorted. Names missing from `index` are returned as
 * they are (the caller reports them).
 */
export function firstPartyPeers(roots: readonly string[], index: ReadonlyMap<string, { json: PackageJson }>): string[] {
  const peers = new Set<string>();
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (seen.has(name)) continue;
    seen.add(name);
    const json = index.get(name)?.json;
    if (!json) continue;
    for (const dep of Object.keys(json.peerDependencies ?? {}))
      if (dep.startsWith(FIRST_PARTY_SCOPE)) {
        peers.add(dep);
        queue.push(dep);
      }
    for (const dep of Object.keys(json.dependencies ?? {})) if (dep.startsWith(FIRST_PARTY_SCOPE)) queue.push(dep);
  }
  return [...peers].sort();
}

/** Story 4.5: a first-party peer the app must pin but cannot: not a workspace package, or not on the publish list. */
export function peerProblems(peers: readonly string[], index: ReadonlyMap<string, unknown>, published: ReadonlySet<string>): string[] {
  return peers.flatMap((name) =>
    !index.has(name)
      ? [`${name} is declared as a peer but is not a first-party package of this repository`]
      : !published.has(name)
        ? [
            `${name} is not published to npm (it is not on the publish list), but a package the app uses declares it as a peer, so the app cannot install it from the registry; eject with --vendor instead`,
          ]
        : [],
  );
}

type WorkspacePackage = FirstPartyPackage;

export interface EjectOptions {
  /** The blueprint (a parsed blueprint or preset file). */
  blueprint: unknown;
  catalog: Catalog;
  /** The root of this repository: where the first-party packages and the lockfile are read from. */
  repoRoot: string;
  /**
   * Story 4.16: where the first-party packages, the lockfile and the publish list are read from. Defaults to the
   * repository at `repoRoot`; a CLI installed from npm passes the release index it carries (first-party.ts).
   */
  source?: FirstPartySource;
  /** The date written in the headers (YYYY-MM-DD); tests pin it. */
  date: string;
  /** Eject a project whose identity is the header-trusting test stub (refused by default). */
  allowStubIdentity?: boolean;
  /**
   * Whether the folder will get a package-lock.json (default true). Without one (`--no-lockfile`) the deploy workflow
   * installs with `npm install` and uses no npm cache, and says how to switch back to `npm ci`.
   */
  lockfile?: boolean;
  /**
   * Story 4.3: where the first-party packages come from. "registry" (the default): the app's package.json names the
   * published @tangebricks/* packages its code imports directly, each at its version, and nothing is copied. "vendor":
   * every package the code reaches is copied into vendor/ as TypeScript source (`--vendor`).
   */
  mode?: EjectMode;
  /**
   * The packages that are published (registry mode refuses any other). Defaults to the repository's publish list
   * (publish-list.ts); tests pass their own.
   */
  published?: readonly string[];
}

/** Where an ejected app's first-party packages come from: the npm registry, or copies in vendor/. */
export type EjectMode = "registry" | "vendor";

export type EjectPlan =
  | {
      ok: true;
      project: string;
      /** Folder-relative path (forward slashes) -> text, keys sorted. */
      files: Record<string, string>;
      mode: EjectMode;
      /** The first-party packages copied into vendor/, by name (none in registry mode). */
      vendored: string[];
      /** Registry mode: the first-party packages the app's package.json names, as name -> exact version (none with --vendor). */
      registry: Record<string, string>;
      warnings: string[];
    }
  | { ok: false; errors: string[] };

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const sortKeys = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const shortName = (name: string) => name.slice(FIRST_PARTY_SCOPE.length);

/** The first line a generated file starts with when it is one the assembler wrote in full ("Assembled by" / "Emitted by"). */
function generatedHeader(text: string): boolean {
  return GENERATED_FILE_HEADERS.some((h) => h.includes("@tangebricks/assembler") && text.startsWith(h));
}

export function ejectedHeader(catalogVersion: string, date: string): string {
  return `// Ejected from Tangebricks ${catalogVersion} on ${date}. This code is yours to edit.`;
}

/** The "yours to edit" header in place of a generated file's first line; other files unchanged. */
function rewriteHeader(path: string, text: string, header: string): string {
  if (!generatedHeader(text)) return text;
  const rest = text.slice(text.indexOf("\n") + 1);
  const isWrangler = path === "wrangler.jsonc" || path.endsWith("/wrangler.jsonc");
  const note =
    isWrangler && text.includes(DATABASE_ID_PLACEHOLDER)
      ? `// Set database_id to your D1 database's id (npx wrangler d1 create <name> prints it) before deploying.\n`
      : "";
  return `${header}\n${note}${rest}`;
}

/** Plans an eject: assembles the blueprint, follows its imports and returns the folder's files. Writes nothing. */
export function planEject(options: EjectOptions): EjectPlan {
  const { catalog, repoRoot } = options;
  const source = options.source ?? repositorySource(repoRoot);
  if (!DATE.test(options.date)) return { ok: false, errors: [`date "${options.date}" is not YYYY-MM-DD`] };
  const assembled = assemble(options.blueprint, catalog);
  if (!assembled.ok) return { ok: false, errors: assembled.errors };
  const errors: string[] = [];
  const warnings = [...(assembled.warnings ?? [])];
  const lock = JSON.parse(assembled.files["project.json"] ?? "{}") as {
    identity?: string;
    bricks?: Array<{ id: string; version?: string; settings?: Record<string, unknown> }>;
    secretRefs?: Array<{ secretName?: string }>;
  };
  if ((lock.identity ?? "stub") === "stub" && !options.allowStubIdentity) {
    return {
      ok: false,
      errors: [
        'identity "stub" trusts a request header, so anyone can claim to be anyone; an ejected app has no access-key gate in front of it. Choose a brick that provides user identity, or pass --allow-stub-identity for a local experiment',
      ],
    };
  }

  // A brick that runs isolated is a Worker of its own (a service binding to `<project>-b-<brick>`), built and deployed by
  // Tangebricks next to the app: the ejected folder would bind to a Worker it does not have.
  const isolated = assembled.order.filter((id) => catalog.bricks[id]?.manifest.isolation === "dispatch");
  if (isolated.length > 0) {
    return {
      ok: false,
      errors: isolated.map(
        (id) =>
          `brick "${id}" cannot be ejected yet: it runs isolated (isolation "dispatch"), as a Worker of its own that Tangebricks builds and deploys beside the app, and eject writes only the app's Worker`,
      ),
    };
  }

  // 1. Follow every import from the generated sources into first-party packages, file by file.
  const mode: EjectMode = options.mode ?? "registry";
  if (mode === "vendor" && source.kind !== "repository")
    return {
      ok: false,
      errors: [
        "--vendor copies the packages' TypeScript sources into the folder, and the command line installed from npm carries none: run --vendor from a checkout of the repository, or eject without it (the app installs the published packages)",
      ],
    };
  const index = source.packages;
  const appFiles = assembled.files;
  const kept = new Map<string, Set<string>>();
  const firstPartyOf = new Map<string, Set<string>>([["", new Set()]]);
  const thirdPartyOf = new Map<string, Set<string>>([["", new Set()]]);
  const queue: Array<{ pkg: WorkspacePackage; file: string; via: string[] }> = [];
  // An error inside a package names what the app imported that led there: the brick (by its package) and the chain.
  const brickOf = new Map(Object.values(catalog.bricks).map((b) => [b.manifest.worker.package, b.manifest.id]));
  const fail = (via: string[], problem: string) => {
    const head = via[0];
    const who = head && brickOf.has(head) ? `brick "${brickOf.get(head)}"` : `package ${head ?? "?"}`;
    errors.push(`${who} cannot be ejected yet: ${problem}${via.length > 1 ? ` (reached through ${via.join(" -> ")})` : ""}`);
  };
  const reach = (owner: string, spec: string, from: string, via: string[]) => {
    const { name, subpath } = packageNameOf(spec);
    const chain = via.at(-1) === name ? via : [...via, name];
    const pkg = index.get(name);
    if (!pkg)
      return fail(
        chain,
        `${from} imports "${spec}", which is not ${source.kind === "repository" ? "a first-party package of this repository" : "a published @tangebricks package of this release"}`,
      );
    const target = exportTarget(pkg.json, subpath);
    if (!target || escapes(target) || !source.hasFile(pkg, target)) return fail(chain, `${from}: "${spec}" is not exported by ${name}`);
    if (owner !== name) firstPartyOf.get(owner)!.add(name);
    queue.push({ pkg, file: target, via: chain });
    return undefined;
  };
  for (const [path, text] of Object.entries(appFiles)) {
    if (!SOURCE_FILE.test(path) || path.startsWith(ASSET_DIR)) continue;
    for (const spec of importSpecifiers(text)) {
      if (isRuntimeModule(spec)) continue;
      if (isRelative(spec)) {
        const found = resolveRelative(path, spec, (p) => Object.hasOwn(appFiles, p));
        if (found === undefined || escapes(found)) errors.push(`${path}: "${spec}" does not resolve inside the app`);
      } else if (spec.startsWith(FIRST_PARTY_SCOPE)) reach("", spec, path, []);
      else thirdPartyOf.get("")!.add(packageNameOf(spec).name);
    }
  }
  while (queue.length > 0) {
    const { pkg, file, via } = queue.pop()!;
    const files = kept.get(pkg.name) ?? new Set<string>();
    kept.set(pkg.name, files);
    if (files.has(file)) continue;
    files.add(file);
    if (!firstPartyOf.has(pkg.name)) firstPartyOf.set(pkg.name, new Set());
    if (!thirdPartyOf.has(pkg.name)) thirdPartyOf.set(pkg.name, new Set());
    if (!SOURCE_FILE.test(file)) continue;
    const from = `${pkg.rel}/${file}`;
    for (const spec of source.imports(pkg, file)) {
      if (isRuntimeModule(spec)) continue;
      if (isRelative(spec)) {
        const found = resolveRelative(file, spec, (p) => !escapes(p) && source.hasFile(pkg, p));
        if (found === undefined) fail(via, `${from}: "${spec}" does not resolve`);
        else if (escapes(found)) fail(via, `${from}: "${spec}" reaches outside ${pkg.name}, so ${pkg.name} cannot be vendored on its own`);
        else queue.push({ pkg, file: found, via });
        continue;
      }
      const { name } = packageNameOf(spec);
      if (name === pkg.name) {
        reach(pkg.name, spec, from, via);
        continue;
      }
      if (!pkg.json.dependencies?.[name] && !pkg.json.peerDependencies?.[name]) {
        fail(via, `${from} imports "${name}", which ${pkg.rel}/package.json does not declare in dependencies or peerDependencies`);
        continue;
      }
      if (name.startsWith(FIRST_PARTY_SCOPE)) reach(pkg.name, spec, from, via);
      else thirdPartyOf.get(pkg.name)!.add(name);
    }
  }
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)].sort() };

  // Story 4.3: registry mode installs every first-party package the code reaches from npm, so each must be published.
  let published: ReadonlySet<string> = new Set();
  if (mode === "registry") {
    try {
      published = new Set(options.published ?? source.published());
    } catch (error) {
      return { ok: false, errors: [`cannot read the publish list: ${(error as Error).message}`] };
    }
    const unlisted = [...kept.keys()].filter((name) => !published.has(name)).sort();
    if (unlisted.length > 0)
      return {
        ok: false,
        errors: unlisted.map(
          (name) =>
            `${name} is not published to npm (it is not on the publish list: experimental bricks and repository-only packages never are), so the app cannot install it from the registry; eject with --vendor to copy it into the folder instead`,
        ),
      };
  }

  // 2. Exact third-party versions, from the repository's lockfile.
  const lockVersions: LockVersions = source.lockVersions();
  const anywhereInLock = (dep: string) => new Set([...lockVersions.values()].flatMap((deps) => (deps.has(dep) ? [deps.get(dep)!] : [])));
  const versionOf = (pkg: WorkspacePackage, dep: string): string | undefined => {
    const locked = lockVersions.get(pkg.rel)?.get(dep);
    if (locked) return locked;
    const declared = pkg.json.dependencies?.[dep] ?? pkg.json.peerDependencies?.[dep];
    if (declared && isExactVersion(declared)) return declared;
    errors.push(`${pkg.rel}: no exact version of "${dep}" in pnpm-lock.yaml`);
    return undefined;
  };

  // 3. The vendored packages (--vendor): the files the app reaches, their notices, and a package.json pointing into vendor/.
  //    In registry mode nothing is copied, but the third-party packages they use are still gathered and pinned.
  const reachedPackages = [...kept.keys()].sort();
  const vendored = mode === "vendor" ? reachedPackages : [];
  const files: Record<string, string> = {};
  const rootLicense = source.license();
  const rootNotice = source.notice();
  const rootThirdParty = new Map<string, Set<string>>();
  const markdown: string[] = [];
  for (const name of reachedPackages) {
    const pkg = index.get(name)!;
    if (mode === "registry") {
      for (const dep of thirdPartyOf.get(name) ?? []) {
        const version = versionOf(pkg, dep);
        if (version) rootThirdParty.set(dep, (rootThirdParty.get(dep) ?? new Set()).add(version));
      }
      continue;
    }
    const dir = `${VENDOR_DIR}/${shortName(name)}`;
    const reached = kept.get(name)!;
    for (const file of [...reached].sort()) files[`${dir}/${file}`] = source.readText(pkg, file);
    for (const meta of PACKAGE_META) {
      if (!source.hasFile(pkg, meta)) continue;
      files[`${dir}/${meta}`] = source.readText(pkg, meta);
      if (meta.endsWith(".md")) markdown.push(`${dir}/${meta}`);
    }
    if (!files[`${dir}/LICENSE`]) files[`${dir}/LICENSE`] = rootLicense;
    if (!files[`${dir}/NOTICE`] && rootNotice) files[`${dir}/NOTICE`] = rootNotice;
    const exportsField = pkg.json.exports;
    const exportsKept =
      exportsField && typeof exportsField === "object"
        ? Object.fromEntries(
            Object.entries(exportsField as Record<string, unknown>).filter(([subpath]) => {
              const target = exportTarget(pkg.json, subpath);
              return target !== undefined && reached.has(target);
            }),
          )
        : exportsField;
    const dependencies: Record<string, string> = {};
    for (const dep of firstPartyOf.get(name) ?? []) dependencies[dep] = `file:../${shortName(dep)}`;
    for (const dep of thirdPartyOf.get(name) ?? []) {
      const version = versionOf(pkg, dep);
      if (!version) continue;
      dependencies[dep] = version;
      rootThirdParty.set(dep, (rootThirdParty.get(dep) ?? new Set()).add(version));
    }
    files[`${dir}/package.json`] = json({
      name,
      version: pkg.json.version ?? "0.0.0",
      private: true,
      license: pkg.json.license ?? "Apache-2.0",
      type: "module",
      ...(exportsKept !== undefined ? { exports: exportsKept } : {}),
      ...(Object.keys(dependencies).length > 0 ? { dependencies: sortKeys(dependencies) } : {}),
    });
  }

  // 4. The app's package.json: every vendored package from vendor/ (--vendor), or each first-party package the app's
  //    code imports directly at its version (registry), and third-party packages at their locked versions. Story 4.5:
  //    in registry mode, also every first-party package declared as a peer anywhere in those packages' first-party
  //    closure (bricks name the SDK and other first-party packages as peers), pinned, so the app owns the one copy and
  //    npm never installs an unlisted peer on its own.
  const emitted = JSON.parse(appFiles["package.json"] ?? "{}") as { dependencies?: Record<string, string> };
  const appDependencies: Record<string, string> = {};
  for (const name of vendored) appDependencies[name] = `file:./${VENDOR_DIR}/${shortName(name)}`;
  const registry: Record<string, string> = {};
  if (mode === "registry") {
    const peers = firstPartyPeers([...firstPartyOf.get("")!], index);
    errors.push(...peerProblems(peers, index, published));
    for (const name of [...new Set([...firstPartyOf.get("")!, ...peers.filter((p) => index.has(p))])].sort()) {
      const version = index.get(name)!.json.version;
      if (!version || !isExactVersion(version)) errors.push(`${index.get(name)!.rel}/package.json: "${name}" has no exact version to depend on`);
      else registry[name] = appDependencies[name] = version;
    }
  }
  const thirdParty = new Set([
    ...Object.keys(emitted.dependencies ?? {}).filter((d) => !d.startsWith(FIRST_PARTY_SCOPE)),
    ...thirdPartyOf.get("")!,
    ...rootThirdParty.keys(),
  ]);
  for (const dep of [...thirdParty].sort()) {
    const locked = anywhereInLock(dep);
    const spec = emitted.dependencies?.[dep];
    const fromVendored = [...(rootThirdParty.get(dep) ?? [])];
    let version: string | undefined;
    if (spec && isExactVersion(spec) && locked.has(spec)) version = spec;
    else if (fromVendored.length === 1) version = fromVendored[0];
    else if (locked.size === 1) version = [...locked][0];
    if (!version) errors.push(`package.json: no single locked version of "${dep}" in pnpm-lock.yaml`);
    else appDependencies[dep] = version;
  }
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)].sort() };

  // 5. The app's own files: "yours to edit" headers, the lock marked ejected, and what a plain checkout needs.
  const catalogVersion = (catalog.catalogVersion ?? "").slice(0, 12) || "unknown";
  const header = ejectedHeader(catalogVersion, options.date);
  // Story 4.18: `npm run add-entity` in an app with entity routes, when its SDK is the installed built package.
  const entityApi =
    mode === "registry" && appFiles["src/entities.json"] && registry["@tangebricks/sdk"]
      ? entityApiContextOf(assembled.order.map((id) => ({ id, manifest: catalog.bricks[id]!.manifest })))
      : undefined;
  for (const [path, text] of Object.entries(appFiles)) {
    if (path === "package.json" || path === "project.json") continue;
    if (path.startsWith(ASSET_DIR)) {
      files[path] = text;
      continue;
    }
    const headed = rewriteHeader(path, text, header);
    files[path] = ejectMigrationsTable(path, headed);
    if (SOURCE_FILE.test(path) && text.includes(PIPELINE_MIGRATIONS_TABLE) && files[path] === headed)
      errors.push(
        `${path}: reads ${PIPELINE_MIGRATIONS_TABLE} in a way eject does not recognise, so its readiness check would never see wrangler's migrations`,
      );
  }
  // Story 6.6: the static assets. A Tangebricks deploy served public/ from its wrapper in front of the app; the ejected
  // entry serves them itself, as the app's not-found handler (wrangler.jsonc sends every request to the Worker first).
  const assetsBinding = assetBindingOf(files["wrangler.jsonc"]);
  if (assetsBinding && Object.keys(appFiles).some((p) => p.startsWith(ASSET_DIR))) {
    const wired = wireAssets(files["src/index.ts"] ?? "", assetsBinding);
    if (!wired) errors.push(`src/index.ts: has no default export eject recognises, so the files in ${ASSET_DIR} would never be served`);
    else {
      files["src/index.ts"] = wired;
      files[ASSETS_MODULE] = assetsModule(header);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  for (const path of markdown) files[path] = unlinkBrokenRelativeLinks(path, files[path]!, files);
  files["project.json"] = json({
    ...(JSON.parse(appFiles["project.json"]!) as Record<string, unknown>),
    ejected: { from: "Tangebricks", catalogVersion: catalog.catalogVersion ?? null, date: options.date },
  });
  const typescriptVersion = [...anywhereInLock("typescript")];
  if (typescriptVersion.length !== 1) return { ok: false, errors: ['package.json: no single locked version of "typescript" in pnpm-lock.yaml'] };
  // Story 6.10: code that imports `node:*` (under nodejs_compat) needs Node's types to type-check, next to the Workers
  // types. Decided by the files' imports, never by which package they came from; the version is the repository's own.
  // In registry mode the packages' sources are not in the folder, but the app still runs (and type-checks) them.
  // Story 4.16: asked of the source (imports and settings read), so a release index answers as the repository does.
  const packageFiles = mode === "registry" ? reachedSourceFiles(kept, index) : [];
  const usesNodeModules =
    Object.entries(files).some(([path, text]) => SOURCE_FILE.test(path) && importSpecifiers(text).some((spec) => spec.startsWith("node:"))) ||
    packageFiles.some(([pkg, file]) => source.imports(pkg, file).some((spec) => spec.startsWith("node:")));
  let nodeTypesVersion: string | undefined;
  if (usesNodeModules) {
    const atRoot = lockVersions.get(".")?.get(NODE_TYPES);
    const anywhere = [...anywhereInLock(NODE_TYPES)];
    nodeTypesVersion = atRoot ?? (anywhere.length === 1 ? anywhere[0] : undefined);
    if (!nodeTypesVersion)
      return {
        ok: false,
        errors: [`package.json: the code imports node:* modules, and there is no single locked version of "${NODE_TYPES}" in pnpm-lock.yaml`],
      };
  }
  // No licence is stamped on the app itself: that is the owner's choice (the vendored packages keep theirs).
  files["package.json"] = json({
    name: assembled.project,
    version: "0.0.0",
    private: true,
    type: "module",
    scripts: {
      dev: "wrangler dev",
      build: "wrangler deploy --dry-run --outdir dist",
      deploy: "wrangler deploy",
      typecheck: "tsc --noEmit",
      "adopt-database": `node ${ADOPT_SCRIPT}`,
      ...(entityApi ? { "add-entity": `node ${ADD_ENTITY_SCRIPT}` } : {}),
    },
    dependencies: sortKeys(appDependencies),
    devDependencies: {
      "@cloudflare/workers-types": WORKERS_TYPES_VERSION,
      ...(nodeTypesVersion ? { [NODE_TYPES]: nodeTypesVersion } : {}),
      typescript: typescriptVersion[0]!,
      wrangler: WRANGLER_VERSION,
    },
  });
  files["tsconfig.json"] = json({
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2023"],
      module: "ESNext",
      moduleResolution: "Bundler",
      types: ["@cloudflare/workers-types", ...(nodeTypesVersion ? ["node"] : [])],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      resolveJsonModule: true,
      verbatimModuleSyntax: true,
    },
    include: ["**/*.ts"],
    exclude: ["node_modules", "dist", ".wrangler", "public"],
  });
  const secretNames = new Set([...secretNamesOf(assembled.order, catalog), ...(lock.secretRefs ?? []).flatMap((r) => (r.secretName ? [r.secretName] : []))]);
  const settings = settingsRead(
    files,
    secretNames,
    packageFiles.flatMap(([pkg, file]) => source.envReads(pkg, file)),
  );
  files["LICENSE"] = rootLicense;
  if (rootNotice) files["NOTICE"] = rootNotice;
  files[".gitignore"] = ["node_modules/", "dist/", ".wrangler/", ".dev.vars", ""].join("\n");
  files[".gitattributes"] = GITATTRIBUTES;
  files[".dev.vars.example"] = devVarsExample(assembled.order, catalog, lock.secretRefs ?? [], settings);
  const database = databaseOf(files["wrangler.jsonc"]);
  if (!database) return { ok: false, errors: ["wrangler.jsonc: declares no D1 database, so there is nothing to migrate or hand over"] };
  files[ADOPT_LIBRARY] = adoptLibrary(header);
  files[ADOPT_SCRIPT] = adoptCommand(header);
  if (entityApi) {
    files[ADD_ENTITY_LIBRARY] = addEntityLibrary(header);
    files[ADD_ENTITY_SCRIPT] = addEntityCommand(header, { reserved: reservedRouteNames(catalog), api: entityApi });
  }
  // Story 15.11: the typed API client, with the types of this app's openapi.json.
  Object.assign(files, clientFiles(header), { [API_TYPES]: apiTypes(JSON.parse(files["openapi.json"]!)) });
  files["package.json"] = withClientScripts(files["package.json"]).text;
  const stubIdentity = (lock.identity ?? "stub") === "stub";
  files[DEPLOY_WORKFLOW] = deployWorkflow({ binding: database.binding, lockfile: options.lockfile !== false, stubIdentity });
  // Story 4.26: the tests (app-tests.ts), and the `test` script with its devDependencies (vitest's types need Node's).
  const testNodeTypes = nodeTypesVersion ?? lockVersions.get(".")?.get(NODE_TYPES);
  if (!testNodeTypes) return { ok: false, errors: [`package.json: no locked version of "${NODE_TYPES}" at the root of pnpm-lock.yaml`] };
  files["package.json"] = withTestScript(files["package.json"]!, { name: NODE_TYPES, version: testNodeTypes });
  Object.assign(files, appTestFiles({ files, binding: database.binding, header }));
  files["README.md"] = readme(
    assembled.project,
    mode === "vendor" ? vendored : Object.keys(registry),
    Boolean(appFiles["src/workflows.json"]),
    settings,
    database,
    {
      servesAssets: Boolean(files[ASSETS_MODULE]),
      lockfile: options.lockfile !== false,
      stubIdentity,
      mode,
      addEntity: Boolean(entityApi),
    },
  );
  // Story 4.25: the coding agent's guide (CLAUDE.md only imports it). Reference pages exist for the published bricks.
  const listed = mode === "registry" ? published : publishedOrNone(source);
  const packageOf = (id: string) => catalog.bricks[id]?.manifest.worker.package;
  files[AGENTS_FILE] = agentsMd({ files, bricks: lock.bricks ?? [], packageOf, mode, published: listed, binding: database.binding });
  files[CLAUDE_FILE] = CLAUDE_MD;
  // The marker's list of written files and their hashes is added when the folder is written (writeEject).
  files[EJECT_MARKER] = json({ ejectedFrom: "Tangebricks", project: assembled.project, catalogVersion: catalog.catalogVersion ?? null, date: options.date });

  const sorted = sortKeys(files);
  const problems = checkEjectedFiles(sorted, { forbiddenPaths: forbiddenPaths(source.kind === "repository" ? repoRoot : source.root), mode });
  if (problems.length > 0) return { ok: false, errors: problems.map((p) => `self-check: ${p}`) };
  return { ok: true, project: assembled.project, mode, files: sorted, vendored, registry, warnings };
}

/** The source files of the reached packages (registry mode asks the source about them; it never reads or writes them). */
function reachedSourceFiles(kept: Map<string, Set<string>>, index: Map<string, WorkspacePackage>): Array<[WorkspacePackage, string]> {
  return [...kept].flatMap(([name, reached]) =>
    [...reached].filter((file) => SOURCE_FILE.test(file)).map((file): [WorkspacePackage, string] => [index.get(name)!, file]),
  );
}

/** The repository's location and this machine's home folder, in every spelling a file could carry them. */
export function forbiddenPaths(repoRoot: string): string[] {
  const home = homedir().replace(/[\\/]+$/, "");
  return [...pathSpellings(resolve(repoRoot)), ...(home.length > 1 ? pathSpellings(home + sep) : [])];
}

/** Story 14.2: the webhook gateway's local-only setting; `npm run deploy` looks for this name in .dev.vars.example. */
const UNSIGNED_WEBHOOKS_SETTING = "PX_WEBHOOK_ALLOW_UNSIGNED";

/** Placeholders for every secret the app's bricks declare (and the blueprint's secret references). Never a value. */
function devVarsExample(order: string[], catalog: Catalog, secretRefs: Array<{ secretName?: string }>, settings: string[]): string {
  const lines = [
    "# Copy to .dev.vars for `wrangler dev`, and set each one in production with `npx wrangler secret put <NAME>`.",
    "# Never commit .dev.vars. Values are left empty on purpose.",
  ];
  const seen = new Set<string>();
  for (const id of order) {
    const manifest = catalog.bricks[id]?.manifest;
    if (!manifest) continue;
    for (const secret of secretDeclarations(manifest)) {
      if (seen.has(secret.name)) continue;
      seen.add(secret.name);
      const note = secret.generate ? "required; generate one: openssl rand -hex 32" : secret.optional ? "optional" : "required";
      lines.push("", `# ${id}: ${note}`, `${secret.name}=`);
    }
  }
  lines.push(...emailProviderNote(seen));
  for (const ref of secretRefs) {
    if (!ref.secretName || seen.has(ref.secretName)) continue;
    seen.add(ref.secretName);
    lines.push("", "# from the blueprint's secret references", `${ref.secretName}=`);
  }
  if (settings.includes(ACCESS_KEY_SETTING)) {
    lines.push(
      "",
      "# The access key of a Tangebricks deploy. No access-key gate stands in front of an ejected app; the code reads this key",
      "# only where a route opens to it (sent in the x-poc-key header). Optional: unset, those routes stay closed to everyone",
      "# but platform operators. If you set it, use a long random value (openssl rand -hex 32) and `wrangler secret put` it.",
      `${ACCESS_KEY_SETTING}=`,
    );
  }
  if (settings.includes(UNSIGNED_WEBHOOKS_SETTING)) {
    lines.push(
      "",
      '# Local development only: "dev" accepts unsigned webhooks from anyone who can reach the app. Never set it on a deployed Worker.',
      `# ${UNSIGNED_WEBHOOKS_SETTING}=`,
    );
  }
  const plainSettings = settings.filter((name) => name !== ACCESS_KEY_SETTING && name !== UNSIGNED_WEBHOOKS_SETTING);
  if (plainSettings.length > 0) {
    lines.push(
      "",
      "# Settings the code reads that no brick declares as a secret. All optional: uncomment the ones you use (in production,",
      "# put them under `vars` in wrangler.jsonc, or use `wrangler secret put` when the value is sensitive).",
      ...plainSettings.map((name) => `# ${name}=`),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The secret names the app's bricks declare. */
function secretNamesOf(order: string[], catalog: Catalog): string[] {
  return order.flatMap((id) => {
    const manifest = catalog.bricks[id]?.manifest;
    return manifest ? secretDeclarations(manifest).map((s) => s.name) : [];
  });
}

/** Binding names a wrangler.jsonc declares (`"binding": "DB"`): bindings, not settings. */
const BINDING = /"binding"\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/g;

/** The environment settings the app's code (vendored code included) reads, minus secrets and bindings, sorted. */
function settingsRead(files: Record<string, string>, secrets: Set<string>, alsoRead: readonly string[] = []): string[] {
  const bindings = new Set<string>();
  const found = new Set<string>(alsoRead);
  for (const [path, text] of Object.entries(files)) {
    if (path.endsWith("wrangler.jsonc")) for (const m of text.matchAll(BINDING)) bindings.add(m[1]!);
    if (!SOURCE_FILE.test(path) || path.startsWith(ASSET_DIR)) continue;
    for (const name of envReads(text)) found.add(name);
  }
  return [...found].filter((name) => !secrets.has(name) && !bindings.has(name)).sort();
}

/**
 * The readiness check of an ejected app. A Tangebricks deploy records each migration in the pipeline's table (with its
 * sha256); `wrangler d1 migrations apply` records it in wrangler's table (name only). The generated query reads the first;
 * the ejected one reads whichever exist, so a database migrated either way reports ready, and a sha256 is still compared
 * where one was recorded. What the assembler emits for Tangebricks deploys is unchanged.
 */
// Old internal name, kept: renaming would break deployed apps.
const PIPELINE_MIGRATIONS_TABLE = "_projectx_migrations";
const GENERATED_READINESS_QUERY = `db!.prepare("SELECT name, sha256 FROM ${PIPELINE_MIGRATIONS_TABLE}").all<{ name: string; sha256?: string }>()`;
const EJECTED_READINESS_QUERY = [
  "(async () => {",
  `      // Ejected: migrations recorded by a Tangebricks deploy (${PIPELINE_MIGRATIONS_TABLE}, with sha256) or by`,
  `      // wrangler d1 migrations apply (${WRANGLER_MIGRATIONS_TABLE}, names only; keep wrangler.jsonc's migrations_table in step).`,
  `      const found = await db!.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('${PIPELINE_MIGRATIONS_TABLE}', '${WRANGLER_MIGRATIONS_TABLE}')").all<{ name: string }>();`,
  "      const tables = new Set((found.results ?? []).map((t) => t.name));",
  "      const parts = [",
  `        ...(tables.has("${PIPELINE_MIGRATIONS_TABLE}") ? ["SELECT name, sha256 FROM ${PIPELINE_MIGRATIONS_TABLE}"] : []),`,
  `        ...(tables.has("${WRANGLER_MIGRATIONS_TABLE}") ? ["SELECT name, NULL AS sha256 FROM ${WRANGLER_MIGRATIONS_TABLE}"] : []),`,
  "      ];",
  "      if (parts.length === 0) return { results: [] as Array<{ name: string; sha256?: string }> };",
  '      return db!.prepare(parts.join(" UNION ALL ")).all<{ name: string; sha256?: string }>();',
  "    })()",
].join("\n");
const MIGRATIONS_DIR_LINE = /("migrations_dir"\s*:\s*"[^"]*")/g;

/** wrangler's migrations table named in wrangler.jsonc files, and the ejected readiness query in source files. */
function ejectMigrationsTable(path: string, text: string): string {
  if (path === "wrangler.jsonc" || path.endsWith("/wrangler.jsonc")) {
    if (text.includes('"migrations_table"')) return text;
    return text.replace(MIGRATIONS_DIR_LINE, `$1,\n      "migrations_table": "${WRANGLER_MIGRATIONS_TABLE}"`);
  }
  if (SOURCE_FILE.test(path)) return text.split(GENERATED_READINESS_QUERY).join(EJECTED_READINESS_QUERY);
  return text;
}

/** A generated wrangler.jsonc as JSON (its comments are whole lines), or undefined when there is none or it does not parse. */
function wranglerConfig(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The assets binding wrangler.jsonc declares, if any. */
function assetBindingOf(text: string | undefined): string | undefined {
  const binding = (wranglerConfig(text)?.assets as { binding?: unknown } | undefined)?.binding;
  return typeof binding === "string" ? binding : undefined;
}

interface EjectedDatabase {
  binding: string;
  name: string;
}

/** The first D1 database wrangler.jsonc declares: the one the app's migrations run on. */
function databaseOf(text: string | undefined): EjectedDatabase | undefined {
  const first = (wranglerConfig(text)?.d1_databases as Array<{ binding?: unknown; database_name?: unknown }> | undefined)?.[0];
  return typeof first?.binding === "string" && typeof first.database_name === "string" ? { binding: first.binding, name: first.database_name } : undefined;
}

/** Markdown links to relative targets that the ejected folder does not have become plain text. */
function unlinkBrokenRelativeLinks(path: string, text: string, files: Record<string, string>): string {
  const paths = Object.keys(files);
  return text.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (whole: string, label: string, target: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) return whole;
    const resolved = posix.normalize(posix.join(posix.dirname(path), target.split("#")[0]!));
    const exists = !escapes(resolved) && (Object.hasOwn(files, resolved) || paths.some((f) => f.startsWith(`${resolved}/`)));
    return exists ? whole : label;
  });
}

/** Settings a Tangebricks deploy binds by itself, with what the owner of an ejected app sets instead. */
const PLATFORM_SETTINGS: Readonly<Record<string, string>> = {
  PX_APP_BASE_URL: "the app's public origin (https://...), for links in emails; Tangebricks set it to the workers.dev address",
  PX_ENVIRONMENT: '"production" for the live app: placeholder delivery adapters then refuse to send; Tangebricks set preview or production',
  [ACCESS_KEY_SETTING]: "optional secret; only routes that open to the access key read it (see .dev.vars.example)",
};

function readme(
  project: string,
  /** The vendored packages (--vendor), or the packages installed from npm (registry mode). */
  firstParty: string[],
  hasWorkflows: boolean,
  settings: string[],
  database: EjectedDatabase,
  shape: { servesAssets: boolean; lockfile: boolean; stubIdentity: boolean; mode: EjectMode; addEntity?: boolean },
): string {
  const { servesAssets } = shape;
  const vendor = shape.mode === "vendor";
  const platform = settings.filter((s) => Object.hasOwn(PLATFORM_SETTINGS, s));
  return [
    `# ${project}`,
    "",
    "This app was ejected from Tangebricks. It builds and deploys with plain npm and wrangler, and it needs nothing",
    "from the Tangebricks repository. The code is yours to edit.",
    "",
    "## What is here",
    "",
    "- `src/`: the app's Worker (a Hono app). `src/index.ts` mounts every route and the scheduled handler.",
    ...(servesAssets ? ["- `public/`: the static files (the landing page), served by `src/ejected-assets.ts`."] : []),
    "- `client/`: a typed client for the app's API, for a browser or another Worker. `npm run client` writes its types",
    "  from `openapi.json` (https://github.com/tangebricks/tangebricks/blob/main/docs/typed-client.md). Delete it if you",
    "  do not use it.",
    "- `migrations/`: the D1 migrations, in the order they run.",
    ...(vendor
      ? [
          `- \`${VENDOR_DIR}/\`: the Tangebricks packages the app uses (${firstParty.join(", ")}), copied as TypeScript source.`,
          "  Only the files the app reaches are copied. Each keeps its licence.",
        ]
      : []),
    "- `project.json`: a record of what was assembled (bricks, versions, settings), marked `ejected`. Nothing reads it.",
    "- `wrangler.jsonc`: the Worker's configuration. `tsconfig.json`: type-checking (`npm run typecheck`).",
    "- `.dev.vars.example`: the secrets and settings the app reads, with no values.",
    "- `test/` and `vitest.config.ts`: the app's tests, run with `npm test` in the Workers runtime on a local D1",
    "  (https://github.com/tangebricks/tangebricks/blob/main/docs/test-your-app.md).",
    `- \`${ADOPT_SCRIPT}\` (its code in \`${ADOPT_LIBRARY}\`): hands a database a Tangebricks deploy migrated over to wrangler (below).`,
    ...(shape.addEntity
      ? [
          `- \`${ADD_ENTITY_SCRIPT}\` (its code in \`${ADD_ENTITY_LIBRARY}\`): \`npm run add-entity <name> [field:type ...]\` adds a table`,
          "  (its declaration, migration, readiness entry, OpenAPI description and privacy rule). Run it with no name for its",
          "  usage; the first lines of its code list the field types. The steps by hand: docs/add-a-table.md in the Tangebricks repository.",
        ]
      : []),
    `- \`${DEPLOY_WORKFLOW}\`: a GitHub Actions workflow that deploys on every push to main (below).`,
    "",
    ...(vendor
      ? [
          `**The \`${FIRST_PARTY_SCOPE}*\` packages are installed from \`${VENDOR_DIR}/\` (\`file:./${VENDOR_DIR}/...\`), not from npm.** They are the`,
          "copies this app was ejected with; edit them there. Changing these dependencies to registry versions would install other code.",
        ]
      : [
          `**The \`${FIRST_PARTY_SCOPE}*\` packages come from npm.** \`package.json\` names the ones the app's code imports (${firstParty.join(", ")}),`,
          "each at the exact version it was ejected with; npm installs the packages they need with them. They are built",
          "JavaScript under `node_modules/`, not code to edit here: to change one, eject again with `--vendor`, which copies",
          "their TypeScript source into `vendor/` for you to own.",
        ]),
    "",
    "## Install",
    "",
    "```sh",
    "npm ci        # or npm install when there is no package-lock.json",
    "```",
    "",
    "## Run locally",
    "",
    "```sh",
    "cp .dev.vars.example .dev.vars   # then fill in the values",
    `npx wrangler d1 migrations apply ${database.name} --local`,
    "npx wrangler dev",
    "```",
    "",
    "## Deploy on a new database",
    "",
    "```sh",
    `npx wrangler d1 create ${database.name}         # put the database id it prints in wrangler.jsonc (database_id)`,
    `npx wrangler d1 migrations apply ${database.name} --remote`,
    "npx wrangler secret put <NAME>             # once per secret in .dev.vars.example",
    "npx wrangler deploy",
    "```",
    "",
    "`npm run build` bundles the Worker into `dist/` without deploying (`wrangler deploy --dry-run`).",
    "",
    "## Take over the database of an app deployed with Tangebricks",
    "",
    "A database a Tangebricks deploy migrated records its migrations in `_projectx_migrations`; wrangler's own table",
    `(\`${WRANGLER_MIGRATIONS_TABLE}\`) is empty. Run \`wrangler d1 migrations apply\` on it as it is and wrangler would run every`,
    "migration again. Hand the database over first, once:",
    "",
    "```sh",
    "# wrangler.jsonc: database_id = the id of the database the app runs on now (and database_name its name)",
    "npm run adopt-database -- --remote --dry-run   # what it would record; writes nothing",
    "npm run adopt-database -- --remote             # records the migrations that ran in wrangler's table",
    `npx wrangler d1 migrations list ${database.name} --remote   # nothing pending (or only migrations newer than the app)`,
    "```",
    "",
    "It refuses, and writes nothing, when a migration that ran is not in `migrations/` or its sha256 differs from the file",
    "here: eject again from the release the app was deployed with, or a newer one, and keep the migration files byte for",
    "byte (`.gitattributes` stops git from changing their line endings). It also refuses when a migration file was",
    "renumbered after wrangler recorded it under its old name (wrangler compares file names and would run it again), and,",
    "with `--remote`, when the database wrangler reaches is not the one `wrangler.jsonc` names (its id and name are",
    "printed first; `--force-database` overrides that check). Running it again writes nothing. Then set the",
    "Worker's secrets (`npx wrangler secret put <NAME>`) and deploy. The app's data stays where it is. A session secret",
    "with a new value only signs everyone out once; their accounts and passwords are unchanged.",
    "",
    "## Deploy from GitHub Actions",
    "",
    ...(shape.stubIdentity
      ? [
          `This app was ejected with \`--allow-stub-identity\`: its identity trusts a request header. \`${DEPLOY_WORKFLOW}\` only`,
          "fails, so it is never deployed as it is. Choose a brick that provides user identity and eject again.",
        ]
      : [
          `\`${DEPLOY_WORKFLOW}\` runs on every push to main and from the Actions tab (on main only). It installs with`,
          `\`${shape.lockfile ? "npm ci --ignore-scripts" : "npm install --ignore-scripts"}\`, type-checks, builds, runs the tests (\`npm test\`), stops if \`wrangler.jsonc\` still has no database id, stops if a`,
          `hand-over is still due (\`npm run adopt-database -- --remote --check --database ${database.binding}\`), applies the migrations`,
          `(\`wrangler d1 migrations apply ${database.binding} --remote\`) and then deploys (\`wrangler deploy\`). Add two repository`,
          "secrets first: `CLOUDFLARE_API_TOKEN` (a scoped API token that can edit Workers scripts and D1) and",
          "`CLOUDFLARE_ACCOUNT_ID`. Only the wrangler steps see them. The actions are pinned to release commits.",
          ...(shape.lockfile
            ? []
            : [
                "",
                "This folder has no `package-lock.json` (it was ejected with `--no-lockfile`), so the workflow installs with",
                "`npm install` and no npm cache. Run `npm install`, commit the lockfile, and switch the workflow to `npm ci`.",
              ]),
          "",
          "The migrations are applied before the new code is deployed, so for a moment the old code runs on the new schema.",
          "Write migrations that only add (new tables, new nullable columns), and remove or rename in a later release, once no",
          "deployed code uses the old shape.",
        ]),
    "",
    "## Migrations and `/readyz`",
    "",
    `\`/readyz\` answers 200 once every migration listed in \`MIGRATIONS\` (in \`src/index.ts\`) has run. It accepts migrations`,
    `recorded by \`wrangler d1 migrations apply\` (the \`${WRANGLER_MIGRATIONS_TABLE}\` table named by \`migrations_table\` in`,
    "`wrangler.jsonc`) and those recorded by an earlier Tangebricks deploy. When you add a migration, add its file name to",
    "`MIGRATIONS` too, or `/readyz` will not wait for it. Leave the migrations that have already run as they are.",
    ...(settings.length > 0
      ? [
          "",
          "## Settings",
          "",
          "The code reads these settings when they are set (all optional; see `.dev.vars.example`):",
          "",
          ...settings.map((s) => `- \`${s}\``),
        ]
      : []),
    "",
    "## Differences from a Tangebricks deploy",
    "",
    "- There is no access-key gate in front of the app: every route is public, behind the app's own identity guard.",
    "  `/readyz` and `/openapi.json` answer without a key too.",
    ...(platform.length > 0
      ? [
          "- Tangebricks set some settings for you; set them yourself (`vars` in wrangler.jsonc, or a secret):",
          ...platform.map((s) => `  - \`${s}\`: ${PLATFORM_SETTINGS[s]}.`),
        ]
      : []),
    ...(hasWorkflows
      ? [
          "- `src/workflows.json` is kept as a record only: the workflows in it do not run. The Tangebricks graph runner that",
          "  ran them (a Cloudflare Workflow and its signed trigger route) is not part of the ejected app.",
        ]
      : []),
    ...(vendor
      ? [
          "- Upgrades are yours: the vendored packages no longer follow Tangebricks releases. To take a newer release, eject it",
          "  again to another folder and compare the two yourself.",
        ]
      : [
          `- Upgrades: the \`${FIRST_PARTY_SCOPE}*\` packages are pinned to exact versions. \`npx @tangebricks/cli@latest upgrade\``,
          "  lists the newer releases with their CHANGELOG notes and new migrations (it changes nothing); add `--apply` to take",
          "  them (pins, `project.json`, the new migrations), and `--accept-major <brick>` for a major. It never rewrites the",
          "  generated wiring: a brick that needs new wiring is held back. See docs/upgrading-an-app.md in the Tangebricks repository.",
        ]),
    "",
    "## Licence",
    "",
    ...(vendor
      ? ["The vendored packages are Apache-2.0: see `LICENSE`, `NOTICE` and each package's own `LICENSE`. `package.json` names no"]
      : ["The Tangebricks packages are Apache-2.0: see `LICENSE`, `NOTICE` and each installed package's own. `package.json` names no"]),
    "licence for the app itself; choose your own.",
    "",
  ].join("\n");
}
