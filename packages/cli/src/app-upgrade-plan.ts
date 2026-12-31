// Story 4.31: what `tangebricks upgrade` would do to an app made with `npm create` (or a registry-mode eject). For every
// @tangebricks/* dependency: the pinned version, the registry's `latest`, the kind of move, the CHANGELOG sections in
// between, and for a brick the migrations it adds (destructive ones flagged) and how its manifest's wiring changed.
// Then which moves apply, which need `--accept-major`, which are held back, and the files an apply writes: the pins in
// package.json, the versions in project.json, each new migration (after the app's highest counter) and its MIGRATIONS
// entry in src/index.ts (add-entity's code). Reads the folder and asks the registry; writes nothing.
// Story 14.18: the moves are one set npm can install (app-peers.ts), and the wiring a brick's new release needs in the
// app's own code is merged into it when it merges cleanly (app-wiring.ts).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import {
  changelogExcerpt,
  checkBrickConfig,
  checkSettingsUpgrade,
  parseChangelog,
  secretDeclarations,
  upgradeAckKey,
  versionChangeKind,
  withEntityReadiness,
} from "@tangebricks/assembler";
import type { BrickManifestFile, Catalog, ChangelogExcerptEntry, ProjectLock } from "@tangebricks/assembler";
import { lintMigration } from "@tangebricks/assembler/migration-lint";
import { planHono, withHono } from "./app-hono.ts";
import { installableSet, needsOf, rootWaits } from "./app-peers.ts";
import type { AppPackage, InstallableSet, Wait } from "./app-peers.ts";
import { WIRED_FILES, planWiring } from "./app-wiring.ts";
import type { BrickRelease, WiringResult } from "./app-wiring.ts";
import type { WiringChange } from "./generated-merge.ts";
import { triggerChanges } from "./app-triggers.ts";
import type { HonoPackageJson, HonoPlan, HonoUser } from "./app-hono.ts";
import { migrationFileName, migrationKey, nextMigrationCounter, registeredMigrations, windowsLines, withMigrations } from "./add-entity.ts";
import type { UpgradeRegistry } from "./npm-registry.ts";

const SCOPE = "@tangebricks/";
export const UPGRADE_FILES = { packageJson: "package.json", lock: "project.json", entry: "src/index.ts", migrations: "migrations" } as const;

/** How a version moves. A move to a release of the same version from its prerelease is "release". */
export type MoveKind = "patch" | "minor" | "major" | "prerelease" | "release";

export interface PackageMove {
  name: string;
  /** The brick id, when the package is a brick (its new tarball has a brick manifest). */
  brick: string | undefined;
  /** The capabilities the new version provides, each at its version (`provides`' `@x.y.z`, else the brick's), as the assembler records them. */
  capabilities: Record<string, string>;
  from: string;
  to: string;
  kind: MoveKind;
  /** A major, a 0.x minor, or a move from or to a prerelease: applied only with `--accept-major <brick>`. */
  needsAck: boolean;
  /** The acknowledgement key (`<brick>@<major>`), also accepted by `--accept-major`. */
  ackKey: string;
  notes: ChangelogExcerptEntry[];
  /** For a brick: the migrations its new version adds to this app, in its own order. */
  migrations: Array<{ key: string; sql: string; destructive: string[] }>;
  /** Why the move is held back (wiring the app needs, a destructive migration, a changed migration). */
  held: string[];
  /** Manifest changes that are met once the app's code has the wiring of the new release; what holds it back otherwise. */
  wiring: string[];
  /** Why the move waits for another package, when npm could not install it without that one. */
  waits: Wait | undefined;
  /** Changes the apply makes no file for (rate limits, routes, tools, settings with a default). */
  followUps: string[];
  status: "apply" | "refused" | "held" | "waiting";
}

/** A package in the way of the set, why, and what clears it. */
export interface Blocker {
  name: string;
  why: string[];
  fix: "wiring" | "by hand" | { wait: Wait };
}

/** What the upgrade could take if every breaking move were accepted. */
interface FullUpgrade {
  /** The `--accept-major` values it needs. */
  accept: string[];
  applies: string[];
  /** The packages in the way, each with the reasons; empty when everything moves. */
  blocked: Blocker[];
  waiting: string[];
}

export interface UpgradePlan {
  moves: PackageMove[];
  upToDate: string[];
  /** Pinned newer than `latest`, or not pinned to an exact version: left alone. */
  leftAlone: string[];
  /** What happens to the app's own hono (story 14.16). */
  hono: HonoPlan;
  /** The wiring merged into the app's own code, by file. */
  wiring: Record<string, WiringChange[]>;
  /** The readiness check of src/index.ts gets the lines that read the entities' columns (story 14.15). */
  readiness: boolean;
  /** Packages in the app that already do not fit each other, whatever moves. */
  misfits: string[];
  /** The app's own tables the wiring needs, as migrations it adds. */
  tables: string[];
  /** Files that describe the app and are left behind (mcp-tools.json). */
  stale: string[];
  /** Changed operations of openapi.json that the user changed too: left as they are. */
  operations: string[];
  /** What is in the way of the moves this run leaves, and what waits for it. */
  blocked: Blocker[];
  waiting: string[];
  /** With every refused move accepted; undefined when none is refused. */
  full: FullUpgrade | undefined;
  /** package.json has a `test` script (an app made before it came in has none). */
  testScript: boolean;
  /** `npm run deploy` runs wrangler's own deploy (what eject writes) and no migrations; `env` is the --env it names. */
  plainDeploy: { env: string | undefined } | undefined;
  /** wrangler.jsonc has 4.30's env.staging and env.production. */
  envBlocks: boolean;
  /** The D1 binding `npm run dev` migrates (wrangler.jsonc's first). */
  binding: string | undefined;
  /** What `--apply` writes: path -> new text (only for moves whose status is "apply", and the app's hono). */
  files: Record<string, string>;
}

type Version = { release: string; pre: string | undefined };
const splitVersion = (v: string): Version | null => {
  const m = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  return m ? { release: m[1]!, pre: m[2] } : null;
};

/** Compares two prerelease tags as semver does: dot parts, numbers numerically and below words. */
function comparePre(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : undefined;
    const ny = /^\d+$/.test(y) ? Number(y) : undefined;
    if (nx !== undefined && ny !== undefined) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (nx !== undefined) return -1;
    else if (ny !== undefined) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * The kind of a move from `from` to `to` (Studio's versionChangeKind on the release part, plus prereleases), "same",
 * "downgrade", or null when either is not an exact version.
 */
export function moveKind(from: string, to: string): MoveKind | "same" | "downgrade" | null {
  const a = splitVersion(from);
  const b = splitVersion(to);
  if (!a || !b) return null;
  const kind = versionChangeKind(a.release, b.release);
  if (kind === null) return null;
  if (kind === "downgrade") return "downgrade";
  // Out of a prerelease (to a later release) or into one: a prerelease move, whatever the release parts say.
  if (kind !== "same") return b.pre !== undefined ? "prerelease" : a.pre !== undefined ? "release" : kind;
  if (a.pre === b.pre) return "same";
  if (b.pre === undefined) return "release";
  if (a.pre === undefined) return "downgrade";
  return comparePre(b.pre, a.pre) > 0 ? "prerelease" : "downgrade";
}

/** Whether a move needs `--accept-major`: a major, a 0.x minor (semver's breaking change below 1.0), or any prerelease move. */
export function needsAcknowledgement(from: string, kind: MoveKind): boolean {
  if (kind === "major" || kind === "prerelease" || kind === "release") return true;
  return kind === "minor" && splitVersion(from)?.release.startsWith("0.") === true;
}

/** A deploy script that runs `wrangler deploy` itself and applies no migrations, and the environment it names. */
function plainDeploy(script: string): { env: string | undefined } | undefined {
  if (!/\bwrangler\s+deploy\b/.test(script) || /\bmigrations\s+apply\b/.test(script)) return undefined;
  return { env: /\s(?:--env|-e)[\s=]+([\w-]+)/.exec(script)?.[1] };
}

/** The manifest keys whose change needs something the command does not write (wrangler.jsonc, .dev.vars, who may do what). */
const HELD_KEYS = ["bindings", "requires", "routePrefixes", "isolation", "adapters"] as const;
/** The keys whose change shows only in the generated sources, which app-wiring.ts brings to the new release. */
const WIRED_KEYS = ["provides", "globalTables", "worker", "privacy", "workspaceData", "rateLimits"] as const;
/** What a changed route leaves for the user: the command does not write the list of MCP tools. */
const ROUTES_CHANGED = "its routes (and so the app's OpenAPI operations and MCP tools) changed; mcp-tools.json is not regenerated";

const STEPS_CHANGED = "it changes how its workflow steps run; read its notes before you deploy workflows that use them";

/** A brick's workflow steps without their summaries: words for a person, which change nothing in the app. */
function withoutSummaries(manifest: Partial<BrickManifestFile>): Array<Record<string, unknown>> {
  return ((manifest.nodes ?? []) as unknown as Array<Record<string, unknown>>).map(({ summary: _, ...step }) => step);
}

/**
 * A brick's workflow steps without what only the engine reads from the package: whether a step is `idempotent` (so it may be
 * retried), and a step's own use of the database or of a binding the brick already asks the app for. Anything else that
 * changes in a step can need something from the app, and holds the brick back.
 */
function stepsTheAppMatches(manifest: Partial<BrickManifestFile>): unknown {
  const asked: unknown = manifest.bindings;
  const has = new Set(["DB", ...(Array.isArray(asked) ? (asked as string[]) : Object.keys(asked ?? {}))]);
  return withoutSummaries(manifest).map(({ idempotent: _, bindings, ...step }) => ({
    ...step,
    needs: ((bindings ?? []) as string[]).filter((name) => !has.has(name)),
  }));
}

/**
 * A secret the new release can do without (`optional`) needs nothing from the app: it is only named. One it needs, one that
 * was optional and no longer is, and one it no longer reads are the user's to deal with first.
 */
function secretChanges(before: Partial<BrickManifestFile>, after: BrickManifestFile): { held: boolean; offered: string[] } {
  const was = new Map(secretDeclarations(before).map((d) => [d.name, JSON.stringify(d)]));
  const is = secretDeclarations(after);
  const added = is.filter((d) => !was.has(d.name));
  const kept = is.filter((d) => was.has(d.name));
  const held = kept.length !== was.size || kept.some((d) => was.get(d.name) !== JSON.stringify(d)) || added.some((d) => !d.optional);
  return { held, offered: held ? [] : added.map((d) => d.name) };
}

const offeredSecrets = (names: readonly string[]) =>
  `it can use ${names.length === 1 ? "a new optional secret" : "new optional secrets"}, ${names.join(", ")}; without ${names.length === 1 ? "it" : "them"} nothing changes. ` +
  "To use one, put it in .dev.vars and run npx wrangler secret put <NAME>. An app that already has a secret of that name gives it to the brick";

const normal = (value: unknown) =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0) || (typeof value === "object" && Object.keys(value).length === 0)
    ? "null"
    : JSON.stringify(value);

/** How a brick's manifest changed between the installed and the new version: what holds it back, and the follow-ups. */
function manifestChanges(
  lockEntry: NonNullable<ProjectLock["bricks"]>[number],
  before: Partial<BrickManifestFile>,
  after: BrickManifestFile,
): { held: string[]; wiring: string[]; followUps: string[] } {
  const held: string[] = [];
  const wiring: string[] = [];
  const followUps: string[] = [];
  const why = (key: string) => `its manifest changes ${key}, which the app's generated wiring has to match`;
  for (const key of HELD_KEYS) if (normal(before[key]) !== normal(after[key])) held.push(why(key));
  if (normal(withoutSummaries(before)) !== normal(withoutSummaries(after))) {
    if (normal(stepsTheAppMatches(before)) !== normal(stepsTheAppMatches(after))) held.push(why("nodes"));
    else followUps.push(STEPS_CHANGED);
  }
  const secrets = secretChanges(before, after);
  if (secrets.held) held.push(why("secrets"));
  if (secrets.offered.length > 0) followUps.push(offeredSecrets(secrets.offered));
  const triggers = triggerChanges(before, after, lockEntry.settings ?? {});
  if (triggers.held) held.push(why("triggers"));
  for (const { id, setting } of triggers.off) followUps.push(`it adds the schedule ${id}, which stays off until the setting ${setting} turns it on`);
  for (const key of WIRED_KEYS) if (normal(before[key]) !== normal(after[key])) wiring.push(why(key));
  // A route that needs no permission: new ones come with the release's notes; for one the app has, it is the user's to decide.
  const routeOf = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
  const known = new Set([...(before.httpRoutes ?? []), ...(before.permissionExempt ?? [])].map(routeOf));
  const exempt = (list: BrickManifestFile["permissionExempt"]) => new Map((list ?? []).map((e) => [routeOf(e), normal(e)]));
  const [was, is] = [exempt(before.permissionExempt), exempt(after.permissionExempt)];
  const altered = [...new Set([...was.keys(), ...is.keys()])].filter((route) => known.has(route) && was.get(route) !== is.get(route));
  if (altered.length > 0) held.push(`its manifest changes permissionExempt, which routes need no permission, for ${altered.join(", ")}`);
  const open = [...is.keys()].filter((route) => !known.has(route));
  if (open.length > 0) {
    // A brick that declared no routes may have had these before, unlisted.
    const verb = before.httpRoutes === undefined ? "now lists" : "adds";
    followUps.push(`it ${verb} routes that need no workspace permission (${open.join(", ")})`);
  }
  // Another brick, or the user's own code, can use a capability: one that goes away is not only wiring.
  const capabilities = (provides: readonly string[] | undefined) => (provides ?? []).map((item) => item.split("@")[0]!);
  const gone = capabilities(before.provides).filter((name) => !capabilities(after.provides).includes(name));
  if (gone.length > 0) held.push(`it no longer provides ${gone.join(", ")}`);
  if (normal(before.httpRoutes) !== normal(after.httpRoutes)) followUps.push(ROUTES_CHANGED);
  // A permission it adds only decides about what is new, and no role or grant of the app has it but by its own default
  // roles. A generated list of every permission is wiring. Any other change is the user's to decide.
  const rights = (list: BrickManifestFile["permissions"]) => new Map((list ?? []).map((p) => [p.id, p]));
  const [allowed, allows] = [rights(before.permissions), rights(after.permissions)];
  const changed = [...allowed.keys()].filter((id) => normal(allowed.get(id)) !== normal(allows.get(id)));
  if (changed.length > 0) held.push(`its manifest changes permissions the app has (${changed.join(", ")}): who may do what is yours to decide`);
  const extra = [...allows.values()].filter((p) => !allowed.has(p.id));
  if (extra.length > 0) wiring.push("it adds permissions, which the app's generated wiring lists");
  for (const p of extra) followUps.push(`it adds the permission ${p.id}, for: ${p.defaultRoles.join(", ")} (${p.description})`);
  const asks = new Map((before.httpRoutes ?? []).map((route) => [routeOf(route), route.permission]));
  const other = (after.httpRoutes ?? []).filter((route) => asks.get(routeOf(route)) !== undefined && asks.get(routeOf(route)) !== route.permission);
  if (other.length > 0) held.push(`its routes ask another permission than before: ${other.map(routeOf).join(", ")}`);
  // hono is kept in step by the upgrade itself (app-hono.ts); the app's pins of anything else are the user's to raise.
  const dependencies = [...new Set([...Object.keys(before.npmDependencies ?? {}), ...Object.keys(after.npmDependencies ?? {})])].filter(
    (name) => name !== "hono" && before.npmDependencies?.[name] !== after.npmDependencies?.[name],
  );
  if (dependencies.length > 0) followUps.push(`its npm dependencies changed (${dependencies.join(", ")}); package.json's own pins of them are not raised`);
  // The settings the app recorded, against the new definitions (the checks Studio's upgrade review runs).
  const catalog = { bricks: { [after.id]: { manifest: after, files: {} } } } as unknown as Catalog;
  const settings = checkSettingsUpgrade({ bricks: [lockEntry] }, catalog);
  for (const error of settings.errors) held.push(error);
  const resolved = checkBrickConfig(after.id, (lockEntry.settings ?? {}) as never, catalog);
  for (const error of resolved) held.push(`a setting has no valid value: ${error}`);
  if (resolved.length === 0)
    for (const added of settings.added) followUps.push(`new setting ${added.setting} takes its default ${JSON.stringify(added.default)}`);
  return { held, wiring, followUps };
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** The app's migrations: file name and SQL, sorted by name. */
function appMigrations(folder: string): Array<{ file: string; sql: string }> {
  const dir = join(folder, UPGRADE_FILES.migrations);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => ({ file, sql: readFileSync(join(dir, file), "utf8") }));
}

/** The installed brick manifest of `name`, when node_modules holds exactly `version`. */
function installedManifest(folder: string, name: string, version: string): BrickManifestFile | undefined {
  const dir = join(folder, "node_modules", ...name.split("/"));
  if (readJson<{ version?: string }>(join(dir, "package.json"))?.version !== version) return undefined;
  return readJson<BrickManifestFile>(join(dir, "brick.manifest.json"));
}

interface PackageHono {
  version?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/** What a package's own package.json says about hono. */
const honoUser = (name: string, version: string, pkg: PackageHono | undefined): HonoUser => ({
  label: `${name} ${version}`,
  dependency: pkg?.dependencies?.hono,
  peer: pkg?.peerDependencies?.hono,
});

const packageJsonOf = (files: Map<string, Buffer>): PackageHono | undefined => {
  try {
    return JSON.parse(files.get("package.json")?.toString("utf8") ?? "null") as PackageHono | undefined;
  } catch {
    return undefined;
  }
};

const migrationsOf = (manifest: { migrations?: string[] } | undefined, read: (path: string) => string | undefined): Record<string, string> =>
  Object.fromEntries((manifest?.migrations ?? []).flatMap((path) => (read(path) === undefined ? [] : [[path, read(path)!]])));

/** Every package of another scope in the lockfile that names one of `names` as a peer. */
function lockedPeers(folder: string, names: ReadonlySet<string>): AppPackage[] {
  const packages = readJson<{ packages?: Record<string, PackageHono> }>(join(folder, "package-lock.json"))?.packages ?? {};
  return Object.entries(packages).flatMap(([path, p]) => {
    const name = path.split("node_modules/").pop()!;
    const needs = Object.entries(p.peerDependencies ?? {}).flatMap(([on, range]) => (names.has(on) ? [{ name: on, range }] : []));
    return path === "" || name.startsWith(SCOPE) || needs.length === 0 ? [] : [{ name, version: p.version ?? "", needs }];
  });
}

/** The hono the app has now (its lockfile's, or the one in node_modules), and what every package of another scope asks of it. */
function lockedHono(folder: string): { installed: string | undefined; others: Array<{ label: string; range: string }> } {
  const packages = readJson<{ packages?: Record<string, PackageHono & { version?: string }> }>(join(folder, "package-lock.json"))?.packages ?? {};
  const others = Object.entries(packages).flatMap(([path, p]) => {
    const name = path.split("node_modules/").pop()!;
    const range = p.dependencies?.hono ?? p.peerDependencies?.hono;
    return path === "" || name.startsWith(SCOPE) || range === undefined ? [] : [{ label: `${name} ${p.version ?? ""}`.trim(), range }];
  });
  const installed = packages["node_modules/hono"]?.version ?? readJson<{ version?: string }>(join(folder, "node_modules", "hono", "package.json"))?.version;
  return { installed, others };
}

/** Whether any code file under src/ names the package. */
function sourceNames(folder: string, name: string): boolean {
  const src = join(folder, "src");
  if (!existsSync(src)) return false;
  return readdirSync(src, { recursive: true, encoding: "utf8" }).some((path) => {
    if (!/\.[cm]?[jt]sx?$/.test(path)) return false;
    const text = readFileSync(join(src, path), "utf8");
    return [`"${name}"`, `'${name}'`, `"${name}/`, `'${name}/`].some((quoted) => text.includes(quoted));
  });
}

const manifestOf = (files: Map<string, Buffer>): BrickManifestFile | undefined => {
  const raw = files.get("brick.manifest.json");
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as BrickManifestFile;
    return parsed.kind === "brick" ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export interface PlanInput {
  folder: string;
  registry: UpgradeRegistry;
  /** `--accept-major` values: a brick or package name, or `<brick>@<major>`. */
  accept: readonly string[];
}

/** The plan, or the problems that stop the command (offline, a package missing on the registry, an unreadable app). */
export function planUpgrade(input: PlanInput): { ok: true; plan: UpgradePlan } | { ok: false; drift?: true; problems: string[] } {
  const { folder, registry } = input;
  const packageText = readFileSync(join(folder, UPGRADE_FILES.packageJson), "utf8");
  const lockText = readFileSync(join(folder, UPGRADE_FILES.lock), "utf8");
  const entryAsIs = readFileSync(join(folder, UPGRADE_FILES.entry), "utf8");
  // Story 14.15: no manifest carries the readiness check, so its new lines are put in first; the wiring is merged after.
  const entryText = withEntityReadiness(entryAsIs);
  const pkg = JSON.parse(packageText) as HonoPackageJson;
  const lock = JSON.parse(lockText) as ProjectLock;
  const wrangler = existsSync(join(folder, "wrangler.jsonc")) ? readFileSync(join(folder, "wrangler.jsonc"), "utf8") : "";
  let config: { env?: Record<string, unknown>; d1_databases?: Array<{ binding?: string }> } = {};
  try {
    // TypeScript's own JSONC reader: comments anywhere and trailing commas, as wrangler accepts them.
    const parsed = ts.parseConfigFileTextToJson("wrangler.jsonc", wrangler);
    if (parsed.error) throw new Error("unreadable");
    config = (parsed.config ?? {}) as typeof config;
  } catch {
    // an unreadable wrangler.jsonc has no env blocks and no binding; the apply refuses without a binding
  }
  const migrations = appMigrations(folder);
  const problems: string[] = [];
  const moves: PackageMove[] = [];
  const upToDate: string[] = [];
  const leftAlone: string[] = [];
  /** The packages that stay at the version the app pins, and the new release's hono of each that could move. */
  const staying: Array<{ name: string; version: string }> = [];
  const nextHono = new Map<string, HonoUser>();
  /** Each moving package's new release, and what a package's package.json says at the version the app has. */
  const nextFiles = new Map<string, Map<string, Buffer>>();
  const fetched = new Map<string, Map<string, Buffer> | undefined>();
  const oldFiles = (name: string, version: string) => {
    const key = `${name}@${version}`;
    if (!fetched.has(key)) {
      const old = registry.files(name, version);
      fetched.set(key, old.ok ? old.value : undefined);
    }
    return fetched.get(key);
  };
  const packageAt = (name: string, version: string): PackageHono | undefined => {
    const here = readJson<PackageHono>(join(folder, "node_modules", ...name.split("/"), "package.json"));
    if (here?.version === version) return here;
    const old = oldFiles(name, version);
    return old && packageJsonOf(old);
  };

  for (const [name, pinned] of Object.entries(pkg.dependencies ?? {})) {
    if (!name.startsWith(SCOPE)) continue;
    const latest = registry.latest(name);
    if (!latest.ok) {
      problems.push(latest.problem);
      continue;
    }
    const kind = moveKind(pinned, latest.value);
    if (kind === null) {
      leftAlone.push(`${name}: ${pinned} is not an exact version (latest ${latest.value})`);
      const version = readJson<{ version?: string }>(join(folder, "node_modules", ...name.split("/"), "package.json"))?.version;
      if (version) staying.push({ name, version });
      continue;
    }
    if (kind === "same") {
      upToDate.push(`${name}@${pinned}`);
      staying.push({ name, version: pinned });
      continue;
    }
    if (kind === "downgrade") {
      leftAlone.push(`${name}: ${pinned} is newer than latest ${latest.value}`);
      staying.push({ name, version: pinned });
      continue;
    }
    const next = registry.files(name, latest.value);
    if (!next.ok) {
      problems.push(next.problem);
      continue;
    }
    nextFiles.set(name, next.value);
    nextHono.set(name, honoUser(name, latest.value, packageJsonOf(next.value)));
    const short = name.slice(SCOPE.length);
    const release = splitVersion(latest.value)!.release;
    const ackKey = upgradeAckKey(short, release);
    const changelog = parseChangelog(next.value.get("CHANGELOG.md")?.toString("utf8") ?? "");
    const fromRelease = splitVersion(pinned)!.release;
    // Out of a prerelease, the release it was a prerelease of is news too.
    const fromPre = splitVersion(pinned)!.pre !== undefined;
    const notes =
      fromRelease === release
        ? [{ version: release, notes: changelog[release] ?? null }]
        : [
            ...(fromPre && changelog[fromRelease] ? [{ version: fromRelease, notes: changelog[fromRelease]! }] : []),
            ...changelogExcerpt(changelog, fromRelease, release),
          ];
    const move: PackageMove = {
      name,
      brick: undefined,
      capabilities: {},
      from: pinned,
      to: latest.value,
      kind,
      needsAck: needsAcknowledgement(pinned, kind),
      ackKey,
      notes,
      migrations: [],
      held: [],
      wiring: [],
      waits: undefined,
      followUps: [],
      status: "apply",
    };
    const after = manifestOf(next.value);
    // A brick that is only installed, because another package names it as a peer, has
    // no wiring, settings or tables in the app: its pin moves like any other package's.
    const onlyInstalled =
      after !== undefined &&
      !lock.bricks?.some((b) => b.id === after.id) &&
      !migrations.some((m) => migrationKey(m.file).startsWith(`${after.id}__`)) &&
      !sourceNames(folder, name);
    if (after && !onlyInstalled) {
      move.brick = after.id;
      for (const item of after.provides ?? []) {
        const at = item.indexOf("@");
        move.capabilities[at > -1 ? item.slice(0, at) : item] = at > -1 ? item.slice(at + 1) : after.version;
      }
      const entry = lock.bricks?.find((b) => b.id === after.id);
      let before: BrickManifestFile | undefined = installedManifest(folder, name, pinned);
      if (!before) {
        const old = registry.files(name, pinned);
        if (!old.ok) {
          problems.push(old.problem);
          continue;
        }
        before = manifestOf(old.value);
      }
      if (!entry) move.held.push(`project.json has no brick ${after.id}`);
      else {
        const changes = manifestChanges(entry, before ?? {}, after);
        move.held.push(...changes.held);
        move.wiring.push(...changes.wiring);
        move.followUps.push(...changes.followUps);
      }
      const prior = migrations.map((m) => ({ sql: m.sql }));
      for (const path of after.migrations ?? []) {
        const file = path.split("/").pop()!;
        const key = `${after.id}__${file}`;
        const sql = next.value.get(path)?.toString("utf8");
        if (sql === undefined) {
          move.held.push(`the package has no ${path}, which its manifest lists`);
          continue;
        }
        const existing = migrations.find((m) => migrationKey(m.file) === key);
        if (existing) {
          // The app has it already (it ran, or will with this release's others): skipped, unless its SQL differs.
          if (existing.sql !== sql)
            move.held.push(`migrations/${existing.file} differs from the new release's ${path} (a migration that ran is never changed)`);
          continue;
        }
        const lint = lintMigration(key, sql, prior);
        const destructive = lint.class === "destructive" ? lint.findings.map((f) => f.message) : [];
        if (destructive.length > 0) move.held.push(`its migration ${file} is destructive: ${destructive.join("; ")}`);
        move.migrations.push({ key, sql, destructive });
        prior.push({ sql });
      }
    }
    moves.push(move);
  }
  if (problems.length > 0) return { ok: false, problems };
  const drift = disagreements(lock, pkg, moves, migrations, (name, version) => brickAt(folder, name, version, oldFiles));
  if (drift.length > 0) return { ok: false, drift: true, problems: drift };

  // Story 14.18: the set that moves together.
  const accepted = (m: PackageMove) => !m.needsAck || input.accept.some((a) => a === m.name.slice(SCOPE.length) || a === m.name || a === m.ackKey);
  const packages: AppPackage[] = [
    ...staying.map(({ name, version }) => ({ name, version, needs: needsOf(packageAt(name, version)) })),
    ...moves.map((m) => ({
      name: m.name,
      version: m.from,
      needs: needsOf(packageAt(m.name, m.from)),
      next: { version: m.to, needs: needsOf(packageJsonOf(nextFiles.get(m.name)!)) },
    })),
    ...lockedPeers(folder, new Set(moves.map((m) => m.name))),
  ];
  const wire = wiringPlanner({
    migrations: new Set(migrations.map((m) => migrationKey(m.file))),
    folder,
    lock,
    entryText,
    moves,
    nextFiles,
    packageAt: (name, version) => brickAt(folder, name, version, oldFiles),
    pkg,
  });
  const choose = (consent: (m: PackageMove) => boolean) =>
    chooseMoves({ moves, packages, pins: new Map(Object.entries({ ...pkg.devDependencies, ...pkg.dependencies })), consent, wire });
  const chosen = choose(accepted);
  const inTheWay = blockers(moves.filter(accepted), chosen);
  const refused = moves.filter((m) => !accepted(m));
  const full =
    refused.length > 0
      ? fullUpgrade(
          moves,
          choose(() => true),
        )
      : undefined;
  for (const m of moves) {
    m.held.push(...(chosen.unwired.get(m.name) ?? []));
    m.waits = chosen.set.waits.get(m.name);
    m.status = !accepted(m) ? "refused" : m.held.length > 0 ? "held" : m.waits ? "waiting" : "apply";
    if (m.status !== "apply") staying.push({ name: m.name, version: m.from });
  }

  const order = Object.keys(pkg.dependencies ?? {});
  staying.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));

  // Story 14.16: the app's hono, against the packages as they will be. One whose package.json cannot be read says nothing.
  const applied = moves.filter((m) => m.status === "apply");
  const users: HonoUser[] = applied.map((m) => nextHono.get(m.name)!);
  if (pkg.dependencies?.hono !== undefined) for (const { name, version } of staying) users.push(honoUser(name, version, packageAt(name, version)));
  const hono = planHono({ pkg, users, ...lockedHono(folder), moving: applied.length > 0, accept: input.accept });
  if (hono.leftAlone) leftAlone.push(hono.leftAlone);

  return {
    ok: true,
    plan: {
      moves,
      upToDate,
      leftAlone,
      hono,
      wiring: chosen.wiring.changes,
      tables: chosen.wiring.migrations.map((m) => m.key),
      stale: chosen.wiring.stale,
      operations: chosen.wiring.operations,
      ...inTheWay,
      misfits: chosen.set.misfits,
      full,
      testScript: pkg.scripts?.test !== undefined,
      plainDeploy: plainDeploy(pkg.scripts?.deploy ?? ""),
      envBlocks: Boolean(config.env && typeof config.env === "object" && "staging" in config.env && "production" in config.env),
      binding: config.d1_databases?.[0]?.binding,
      readiness: applied.length > 0 && entryText !== entryAsIs,
      files: upgradeFiles({ packageText, lockText, lock, entryText, entryAsIs, migrations, moves, hono, wiring: chosen.wiring, wired: chosen.wired }),
    },
  };
}

const sorted = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * Where the app's files name different releases of a brick: a pin raised by hand with the rest of that release left
 * out. The upgrade would call it up to date, and its new tables and wiring would never come.
 */
function disagreements(
  lock: ProjectLock,
  pkg: HonoPackageJson,
  moves: readonly PackageMove[],
  migrations: ReadonlyArray<{ file: string }>,
  releaseAt: (name: string, version: string) => BrickRelease | undefined,
): string[] {
  const have = new Set(migrations.map((m) => migrationKey(m.file)));
  return (lock.bricks ?? []).flatMap(({ id, version }) => {
    const name = `${SCOPE}${id}`;
    const pin = pkg.dependencies?.[name];
    if (pin === undefined) return [`project.json lists ${id}, and package.json has no ${name}: put its pin back, or take the brick out of project.json too`];
    if (splitVersion(pin) === null) return [];
    if (pin !== version)
      return [`project.json has ${id} at ${version}, and package.json pins ${pin}: bring in the rest of that release, or put the pin back to ${version}`];
    // A brick that moves gets every migration it lacks.
    if (moves.some((m) => m.name === name)) return [];
    const listed = (releaseAt(name, pin)?.manifest as BrickManifestFile | undefined)?.migrations ?? [];
    const missing = listed.map((path) => `${id}__${path.split("/").pop()!}`).filter((key) => !have.has(key));
    return missing.length > 0 ? [`migrations/ has no ${missing.join(", ")}, which ${id} ${pin} needs: add it, and its entry in MIGRATIONS`] : [];
  });
}

/** A brick's manifest and migrations at the version the app has: the installed copy, else the registry's. */
function brickAt(
  folder: string,
  name: string,
  version: string,
  oldFiles: (name: string, version: string) => Map<string, Buffer> | undefined,
): BrickRelease | undefined {
  const here = installedManifest(folder, name, version);
  if (here) {
    const dir = join(folder, "node_modules", ...name.split("/"));
    return { manifest: here, files: migrationsOf(here, (path) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : undefined)) };
  }
  const old = oldFiles(name, version);
  const manifest = old && manifestOf(old);
  return manifest && { manifest, files: migrationsOf(manifest, (path) => old!.get(path)?.toString("utf8")) };
}

/** The wiring of these moving bricks. */
type Wire = (bricks: readonly PackageMove[]) => WiringResult;
type Wired = Extract<WiringResult, { ok: true }>;

/** The wiring of a set of moving bricks (app-wiring.ts), with what it reads of the app read once. */
function wiringPlanner(input: {
  folder: string;
  lock: ProjectLock;
  entryText: string;
  moves: readonly PackageMove[];
  nextFiles: ReadonlyMap<string, Map<string, Buffer>>;
  migrations: ReadonlySet<string>;
  packageAt: (name: string, version: string) => BrickRelease | undefined;
  pkg: HonoPackageJson;
}): Wire {
  const { folder, lock, moves } = input;
  let installed: Record<string, BrickRelease> | { missing: string } | undefined;
  const readInstalled = (): Record<string, BrickRelease> | { missing: string } => {
    const out: Record<string, BrickRelease> = {};
    for (const { id } of lock.bricks ?? []) {
      const name = `${SCOPE}${id}`;
      const version = moves.find((m) => m.name === name)?.from ?? input.pkg.dependencies?.[name];
      const release = version === undefined ? undefined : input.packageAt(name, version);
      if (!release) return { missing: `${name}${version === undefined ? "" : `@${version}`}` };
      out[id] = release;
    }
    return out;
  };
  return (bricks) => {
    if (bricks.length === 0) return { ok: true, files: {}, changes: {}, migrations: [], stale: [], operations: [], lock };
    installed ??= readInstalled();
    if (typeof installed.missing === "string")
      return { ok: false, assembled: false, problems: [`the wiring cannot be worked out: ${installed.missing} could not be read`] };
    const files: Record<string, string> = {};
    for (const path of [...WIRED_FILES, "openapi.json", "mcp-tools.json"])
      if (existsSync(join(folder, path))) files[path] = readFileSync(join(folder, path), "utf8");
    files[UPGRADE_FILES.entry] = input.entryText;
    const old = installed as Record<string, BrickRelease>;
    const moving = Object.fromEntries(
      bricks.map((m) => {
        const next = input.nextFiles.get(m.name)!;
        const manifest = manifestOf(next)!;
        return [m.brick!, { manifest, files: migrationsOf(manifest, (path) => next.get(path)?.toString("utf8")) }];
      }),
    );
    return planWiring({ lock, entities: readJson(join(folder, "src", "entities.json")), files, migrations: input.migrations, installed: old, moving });
  };
}

interface Chosen {
  set: InstallableSet;
  wiring: Wired;
  /** The bricks whose wiring the app's code gets. */
  wired: Set<string>;
  /** Bricks held back because their wiring does not merge, by package, with the reasons. */
  unwired: Map<string, string[]>;
}

/** The moves that go together: those consented to and not held back, whose wiring merges, that npm can install with the rest. */
function chooseMoves(input: {
  moves: readonly PackageMove[];
  packages: readonly AppPackage[];
  pins: ReadonlyMap<string, string>;
  consent: (m: PackageMove) => boolean;
  wire: Wire;
}): Chosen {
  const unwired = new Map<string, string[]>();
  /** The bricks among these that need something in the app's code: new wiring, or a migration, whose table may need some. */
  const needy = (bricks: readonly PackageMove[]) => bricks.filter((m) => m.wiring.length > 0 || m.migrations.length > 0);
  const wire = (bricks: readonly PackageMove[]) => input.wire(needy(bricks).length > 0 ? bricks : []);
  // Which brick's change does not merge: one that does not on its own (unless it only assembles with the others), else
  // the ones without which the rest does, else all of them.
  const blame = (bricks: readonly PackageMove[], failed: Extract<WiringResult, { ok: false }>): void => {
    const alone = needy(bricks).flatMap((move) => {
      const result = input.wire([move]);
      return result.ok || (failed.assembled && !result.assembled) ? [] : [{ move, problems: result.problems }];
    });
    const without = alone.length > 0 ? [] : needy(bricks).filter((m) => wire(bricks.filter((o) => o !== m)).ok);
    const together = (without.length > 0 ? without : needy(bricks)).map((move) => ({ move, problems: failed.problems }));
    for (const { move, problems } of alone.length > 0 ? alone : together) unwired.set(move.name, [...move.wiring, ...problems]);
  };
  /** Bricks that change only their routes: the description of the app follows, and nothing holds them back when it cannot. */
  const describe = (bricks: readonly PackageMove[], wiring: Wired): Wired => {
    if (!bricks.some((m) => m.followUps.includes(ROUTES_CHANGED))) return wiring;
    const result = input.wire(bricks);
    if (!result.ok) return { ...wiring, stale: ["openapi.json", "mcp-tools.json"] };
    const text = result.files["openapi.json"];
    return { ...wiring, files: text === undefined ? {} : { "openapi.json": text }, stale: result.stale, operations: result.operations };
  };
  const wanted = () => input.moves.filter((m) => input.consent(m) && m.held.length === 0 && !unwired.has(m.name));
  // First every brick that is wanted, also one that will wait for another: what is in its way is then named at once.
  for (;;) {
    const bricks = wanted().filter((m) => m.brick !== undefined);
    const wiring = wire(bricks);
    if (wiring.ok || !wiring.assembled) break;
    blame(bricks, wiring);
  }
  for (;;) {
    const moves = wanted();
    const set = installableSet(input.packages, input.pins, new Set(moves.map((m) => m.name)));
    const bricks = moves.filter((m) => set.moving.has(m.name) && m.brick !== undefined);
    const wiring = wire(bricks);
    if (wiring.ok && needy(bricks).length === 0) return { set, wiring: describe(bricks, wiring), wired: new Set(), unwired };
    if (wiring.ok) return { set, wiring, wired: new Set(bricks.map((m) => m.brick!)), unwired };
    blame(bricks, wiring);
  }
}

/** What is in the way of `moves` (held back, or waiting for something that is not a move), and what waits for it. */
function blockers(moves: readonly PackageMove[], chosen: Chosen): { blocked: Blocker[]; waiting: string[] } {
  const held = moves.filter((m) => m.held.length > 0 || chosen.unwired.has(m.name));
  const roots = rootWaits(chosen.set.waits, new Set(held.map((m) => m.name)));
  return {
    blocked: [
      ...held.map((m): Blocker => ({ name: m.name, why: [...m.held, ...(chosen.unwired.get(m.name) ?? [])], fix: m.held.length > 0 ? "by hand" : "wiring" })),
      ...roots.map((name): Blocker => ({ name, why: [chosen.set.waits.get(name)!.why], fix: { wait: chosen.set.waits.get(name)! } })),
    ],
    waiting: [...chosen.set.waits.keys()].filter((name) => !roots.includes(name)),
  };
}

/** What moves when every breaking move is accepted, and what is in the way of the rest. */
function fullUpgrade(moves: readonly PackageMove[], chosen: Chosen): FullUpgrade {
  const applies = moves.filter((m) => chosen.set.moving.has(m.name));
  return {
    accept: applies.filter((m) => m.needsAck).map((m) => m.name.slice(SCOPE.length)),
    applies: applies.map((m) => m.name),
    ...blockers(moves, chosen),
  };
}

/** The files an apply writes for the moves whose status is "apply". */
function upgradeFiles(input: {
  packageText: string;
  lockText: string;
  lock: ProjectLock;
  /** src/index.ts with the newest readiness check, and as the app has it. */
  entryText: string;
  entryAsIs: string;
  migrations: ReadonlyArray<{ file: string }>;
  moves: readonly PackageMove[];
  hono: HonoPlan;
  wiring: Wired;
  wired: ReadonlySet<string>;
}): Record<string, string> {
  const applied = input.moves.filter((m) => m.status === "apply");
  if (applied.length === 0 && !input.hono.pin && !input.hono.override) return {};
  const files: Record<string, string> = {
    ...(applied.length > 0 && input.entryText !== input.entryAsIs ? { [UPGRADE_FILES.entry]: input.entryText } : {}),
    ...input.wiring.files,
  };
  // package.json: only the pins and hono's override (its text otherwise as it is).
  let packageText = input.packageText;
  for (const m of applied) {
    const pin = `"${m.name}": "${m.from}"`;
    if (packageText.split(pin).length !== 2) throw new Error(`package.json: expected one ${pin}`);
    packageText = packageText.replace(pin, `"${m.name}": "${m.to}"`);
  }
  files[UPGRADE_FILES.packageJson] = withHono(packageText, input.hono);
  // project.json: each moved brick's version and the versions of the capabilities it provides.
  const lock = structuredClone(input.lock);
  const versions = new Map(applied.filter((m) => m.brick !== undefined).map((m) => [m.brick!, m]));
  let lockChanged = false;
  for (const brick of lock.bricks ?? []) {
    const move = versions.get(brick.id);
    if (!move) continue;
    brick.version = move.to;
    // A brick whose wiring was brought to the new release: also the capabilities it adds, and the settings it runs with.
    const next = input.wired.has(brick.id) ? input.wiring.lock.bricks?.find((b) => b.id === brick.id) : undefined;
    if (next) {
      for (const cap of Object.keys(next.capabilities ?? {})) {
        if (brick.capabilities && !(cap in brick.capabilities)) brick.capabilities = sorted({ ...brick.capabilities, [cap]: move.to });
        if (lock.capabilities && !(cap in lock.capabilities)) lock.capabilities = sorted({ ...lock.capabilities, [cap]: move.to });
      }
      if (next.settings) brick.settings = next.settings;
    }
    // No capability goes away (it would hold the brick back): the ones it has, at their new versions.
    for (const cap of Object.keys(brick.capabilities ?? {})) {
      const version = move.capabilities[cap];
      if (version === undefined) continue;
      brick.capabilities![cap] = version;
      if (lock.capabilities && cap in lock.capabilities) lock.capabilities[cap] = version;
    }
    lockChanged = true;
  }
  const lockText = `${JSON.stringify(lock, null, 2)}\n`;
  if (lockChanged) files[UPGRADE_FILES.lock] = windowsLines(input.lockText) ? lockText.replaceAll("\n", "\r\n") : lockText;
  // The new migrations: bricks in project.json order, each brick's in its own order, after the highest counter.
  const order = new Map((input.lock.bricks ?? []).map((b, i) => [b.id, i]));
  const byLock = applied.filter((m) => m.migrations.length > 0).sort((a, b) => (order.get(a.brick ?? "") ?? Infinity) - (order.get(b.brick ?? "") ?? Infinity));
  let counter = nextMigrationCounter(input.migrations.map((m) => m.file));
  const added: Array<{ name: string; sql: string }> = [];
  for (const move of byLock)
    for (const m of move.migrations) {
      const name = migrationFileName(counter++, m.key);
      added.push({ name, sql: m.sql });
      files[`${UPGRADE_FILES.migrations}/${name}`] = m.sql;
    }
  for (const m of input.wiring.migrations) {
    const name = migrationFileName(counter++, m.key);
    added.push({ name, sql: m.sql });
    files[`${UPGRADE_FILES.migrations}/${name}`] = m.sql;
  }
  if (added.length > 0) {
    const errors: string[] = [];
    const registered = registeredMigrations(input.entryText, errors);
    if (!registered || errors.length > 0) throw new Error(`src/index.ts: ${errors.join("; ") || "no MIGRATIONS list"}`);
    files[UPGRADE_FILES.entry] = withMigrations(input.wiring.files[UPGRADE_FILES.entry] ?? input.entryText, registered, added);
  }
  return files;
}
