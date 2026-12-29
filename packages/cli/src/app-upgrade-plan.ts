// Story 4.31: what `tangebricks upgrade` would do to an app made with `npm create` (or a registry-mode eject). For every
// @tangebricks/* dependency: the pinned version, the registry's `latest`, the kind of move, the CHANGELOG sections in
// between, and for a brick the migrations it adds (destructive ones flagged) and how its manifest's wiring changed.
// Then which moves apply, which need `--accept-major`, which are held back, and the files an apply writes: the pins in
// package.json, the versions in project.json, each new migration (after the app's highest counter) and its MIGRATIONS
// entry in src/index.ts (add-entity's code). Reads the folder and asks the registry; writes nothing.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { changelogExcerpt, checkBrickConfig, checkSettingsUpgrade, parseChangelog, upgradeAckKey, versionChangeKind } from "@tangebricks/assembler";
import type { BrickManifestFile, Catalog, ChangelogExcerptEntry, ProjectLock } from "@tangebricks/assembler";
import { lintMigration } from "@tangebricks/assembler/migration-lint";
import { planHono, withHono } from "./app-hono.ts";
import type { HonoPackageJson, HonoPlan, HonoUser } from "./app-hono.ts";
import { migrationFileName, migrationKey, nextMigrationCounter, registeredMigrations, withMigrations } from "./add-entity.ts";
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
  /** Changes the apply makes no file for (rate limits, routes, tools, settings with a default). */
  followUps: string[];
  status: "apply" | "refused" | "held";
}

export interface UpgradePlan {
  moves: PackageMove[];
  upToDate: string[];
  /** Pinned newer than `latest`, or not pinned to an exact version: left alone. */
  leftAlone: string[];
  /** What happens to the app's own hono (story 14.16). */
  hono: HonoPlan;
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

/** The manifest keys whose change needs wiring the command does not write (src/index.ts, wrangler.jsonc, .dev.vars). */
const WIRING = [
  "bindings",
  "secrets",
  "requires",
  "provides",
  "routePrefixes",
  "triggers",
  "globalTables",
  "worker",
  "privacy",
  "workspaceData",
  "permissions",
  "permissionExempt",
  "isolation",
  "nodes",
  "adapters",
] as const;
/** The manifest keys whose change only shows in openapi.json and mcp-tools.json, which the command does not regenerate. */
const FOLLOW_UP: Record<string, string> = {
  rateLimits: "its rate limits changed",
  httpRoutes: "its routes (and so the app's OpenAPI operations and MCP tools) changed",
};

const normal = (value: unknown) =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0) || (typeof value === "object" && Object.keys(value).length === 0)
    ? "null"
    : JSON.stringify(value);

/** How a brick's manifest changed between the installed and the new version: what holds it back, and the follow-ups. */
function manifestChanges(
  lockEntry: NonNullable<ProjectLock["bricks"]>[number],
  before: Partial<BrickManifestFile>,
  after: BrickManifestFile,
): { held: string[]; followUps: string[] } {
  const held: string[] = [];
  const followUps: string[] = [];
  for (const key of WIRING)
    if (normal(before[key]) !== normal(after[key])) held.push(`its manifest changes ${key}, which the app's generated wiring has to match`);
  for (const [key, what] of Object.entries(FOLLOW_UP))
    if (normal(before[key as keyof BrickManifestFile]) !== normal(after[key as keyof BrickManifestFile])) followUps.push(what);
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
  return { held, followUps };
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
export function planUpgrade(input: PlanInput): { ok: true; plan: UpgradePlan } | { ok: false; problems: string[] } {
  const { folder, registry } = input;
  const packageText = readFileSync(join(folder, UPGRADE_FILES.packageJson), "utf8");
  const lockText = readFileSync(join(folder, UPGRADE_FILES.lock), "utf8");
  const entryText = readFileSync(join(folder, UPGRADE_FILES.entry), "utf8");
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
      followUps: [],
      status: "apply",
    };
    const after = manifestOf(next.value);
    // A brick that is only installed, because another package names it as a peer (credit-wallet, for gateway-adapters), has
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
    if (move.needsAck && !input.accept.some((a) => a === short || a === name || a === ackKey)) move.status = "refused";
    else if (move.held.length > 0) move.status = "held";
    if (move.status !== "apply") staying.push({ name, version: pinned });
    moves.push(move);
  }
  if (problems.length > 0) return { ok: false, problems };

  // Story 14.16: the app's hono, against the packages as they will be. One whose package.json cannot be read says nothing.
  const applied = moves.filter((m) => m.status === "apply");
  const users: HonoUser[] = applied.map((m) => nextHono.get(m.name)!);
  if (pkg.dependencies?.hono !== undefined)
    for (const { name, version } of staying) {
      const here = readJson<PackageHono & { version?: string }>(join(folder, "node_modules", ...name.split("/"), "package.json"));
      const old = here?.version === version ? undefined : registry.files(name, version);
      users.push(honoUser(name, version, old?.ok ? packageJsonOf(old.value) : old ? undefined : here));
    }
  const hono = planHono({ pkg, users, ...lockedHono(folder), moving: applied.length > 0, accept: input.accept });
  if (hono.leftAlone) leftAlone.push(hono.leftAlone);

  return {
    ok: true,
    plan: {
      moves,
      upToDate,
      leftAlone,
      hono,
      envBlocks: Boolean(config.env && typeof config.env === "object" && "staging" in config.env && "production" in config.env),
      binding: config.d1_databases?.[0]?.binding,
      files: upgradeFiles({ packageText, lock, entryText, migrations, moves, hono }),
    },
  };
}

/** The files an apply writes for the moves whose status is "apply". */
function upgradeFiles(input: {
  packageText: string;
  lock: ProjectLock;
  entryText: string;
  migrations: ReadonlyArray<{ file: string }>;
  moves: readonly PackageMove[];
  hono: HonoPlan;
}): Record<string, string> {
  const applied = input.moves.filter((m) => m.status === "apply");
  if (applied.length === 0 && !input.hono.pin && !input.hono.override) return {};
  const files: Record<string, string> = {};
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
    // provides does not change (it would hold the brick back), so the capabilities are the same ones, at their new versions.
    for (const cap of Object.keys(brick.capabilities ?? {})) {
      const version = move.capabilities[cap];
      if (version === undefined) continue;
      brick.capabilities![cap] = version;
      if (lock.capabilities && cap in lock.capabilities) lock.capabilities[cap] = version;
    }
    lockChanged = true;
  }
  if (lockChanged) files[UPGRADE_FILES.lock] = `${JSON.stringify(lock, null, 2)}\n`;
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
  if (added.length > 0) {
    const errors: string[] = [];
    const registered = registeredMigrations(input.entryText, errors);
    if (!registered || errors.length > 0) throw new Error(`src/index.ts: ${errors.join("; ") || "no MIGRATIONS list"}`);
    files[UPGRADE_FILES.entry] = withMigrations(input.entryText, registered, added);
  }
  return files;
}
