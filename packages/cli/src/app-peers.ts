// Story 14.18: which moves of an upgrade npm can install together. A package names the packages it must share with the
// app as peers with a range, and npm refuses an install (ERESOLVE) in which one of them does not fit. So a platform minor
// (sdk 0.6 -> 0.7) is one set: a brick built for ^0.7.0 cannot move without the sdk, and the sdk cannot move while a
// brick that needs ^0.6.0 stays. This works out which of the wanted moves fit together, and why each other one waits.
const SCOPE = "@tangebricks/";

type Parts = [number, number, number];
interface Version {
  parts: Parts;
  pre: string[];
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const COMPARATOR = /^(\^|~|>=|<=|>|<|=)?v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function readVersion(text: string): Version | undefined {
  const m = VERSION.exec(text.trim());
  return m ? { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split(".") ?? [] } : undefined;
}

/** Compares two versions as semver does, prereleases included. */
function compareVersions(a: Version, b: Version): number {
  for (const i of [0, 1, 2] as const) if (a.parts[i] !== b.parts[i]) return a.parts[i] - b.parts[i];
  if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (nx && ny) return Number(x) - Number(y);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** Whether one comparator (`^0.6.0`, `>=1.2`, `4.x`) takes `version`, whatever its prerelease; undefined when it cannot be read. */
function comparatorTakes(text: string, version: Version): boolean | undefined {
  if (text === "*" || text === "x" || text === "X") return true;
  const m = COMPARATOR.exec(text);
  if (!m) return undefined;
  const number = (part: string | undefined) => (part !== undefined && /^\d+$/.test(part) ? Number(part) : undefined);
  const [major, minor] = [Number(m[2]), number(m[3])];
  const patch = minor === undefined ? undefined : number(m[4]);
  const full = patch !== undefined;
  const low: Version = { parts: [major, minor ?? 0, patch ?? 0], pre: full ? (m[5]?.split(".") ?? []) : [] };
  const below = (parts: Parts) => compareVersions({ parts: version.parts, pre: [] }, { parts, pre: [] }) < 0;
  const nextOf: Parts = minor === undefined ? [major + 1, 0, 0] : [major, minor + 1, 0];
  const atLeast = compareVersions(version, low) >= 0;
  switch (m[1] ?? "") {
    case ">=":
      return atLeast;
    case ">":
      return full ? compareVersions(version, low) > 0 : !below(nextOf);
    case "<":
      return compareVersions(version, low) < 0;
    case "<=":
      return full ? compareVersions(version, low) <= 0 : below(nextOf);
    case "~":
      return atLeast && below(nextOf);
    case "^": {
      const next: Parts = major > 0 || minor === undefined ? [major + 1, 0, 0] : minor > 0 || patch === undefined ? [0, minor + 1, 0] : [0, 0, patch + 1];
      return atLeast && below(next);
    }
    default:
      return full ? compareVersions(version, low) === 0 : atLeast && below(nextOf);
  }
}

const namesPrereleaseOf = (text: string, version: Version) => {
  const named = readVersion(text.replace(/^[\^~<>=]+/, ""));
  return named !== undefined && named.pre.length > 0 && named.parts.every((p, i) => p === version.parts[i]);
};

/** Whether npm takes `version` for `range`; undefined when either cannot be read (a tag, a URL, `workspace:^`, `npm:`). */
export function takesVersion(range: string, version: string): boolean | undefined {
  const v = readVersion(version);
  if (!v) return undefined;
  // npm installs any version for a plain `*`, a prerelease too.
  if (range.trim() === "*" || range.trim() === "") return true;
  let unread = false;
  for (const alternative of range.split("||")) {
    const parts = alternative
      .trim()
      .replace(/^(\S+)\s+-\s+(\S+)$/, ">=$1 <=$2")
      .replace(/(\^|~|>=|<=|>|<|=)\s+/g, "$1")
      .split(/\s+/);
    const answers = (parts.length === 1 && parts[0] === "" ? ["*"] : parts).map((part) => comparatorTakes(part, v));
    // As npm does: a prerelease only fits where the range names a prerelease of the same version.
    if (v.pre.length > 0 && !answers.includes(undefined) && !parts.some((part) => namesPrereleaseOf(part, v))) continue;
    if (answers.every((a) => a === true)) return true;
    if (answers.includes(undefined) && !answers.includes(false)) unread = true;
  }
  return unread ? undefined : false;
}

/** A package this one must find in the app at a version its range takes. */
export interface Need {
  name: string;
  range: string;
}

/**
 * What a package's own package.json needs of the app: every peer (hono aside: app-hono.ts keeps that one in step), and
 * its @tangebricks dependencies, because a second copy of one of those is as wrong as a refused install.
 */
export function needsOf(pkg: { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> } | undefined): Need[] {
  const needs = [
    ...Object.entries(pkg?.dependencies ?? {}).filter(([name]) => name.startsWith(SCOPE)),
    ...Object.entries(pkg?.peerDependencies ?? {}).filter(([name]) => name !== "hono"),
  ];
  return needs.map(([name, range]) => ({ name, range }));
}

/** A package in the app: what it needs now and, when a newer release could be taken, that release. */
export interface AppPackage {
  name: string;
  version: string;
  needs: Need[];
  next?: { version: string; needs: Need[] };
}

export interface Wait {
  /** The package that keeps this one back. */
  on: string;
  /** This one needs a version of `on` the app will not have, or `on` needs the version this one has now. */
  kind: "needs" | "neededBy";
  why: string;
}

export interface InstallableSet {
  moving: Set<string>;
  /** Each wanted move that is not in the set, and why. */
  waits: Map<string, Wait>;
  /** What already does not fit in the app and stays that way: npm may refuse any install. */
  misfits: string[];
}

/**
 * The part of `wanted` whose packages, with everything that stays, fit each other. `pins` are the app's own
 * exact versions of packages that are not in `packages`. A range that cannot be read holds nothing back.
 */
export function installableSet(packages: readonly AppPackage[], pins: ReadonlyMap<string, string>, wanted: ReadonlySet<string>): InstallableSet {
  const moving = new Set(packages.filter((p) => p.next && wanted.has(p.name)).map((p) => p.name));
  const waits = new Map<string, Wait>();
  const byName = new Map(packages.map((p) => [p.name, p]));
  const versionOf = (name: string, moved: boolean) => {
    const p = byName.get(name);
    return p ? (moved ? p.next!.version : p.version) : pins.get(name);
  };
  for (;;) {
    const misfits: string[] = [];
    let both: [string, Wait] | undefined;
    let dropped = false;
    for (const p of packages) {
      const moves = moving.has(p.name);
      const version = moves ? p.next!.version : p.version;
      for (const need of (moves ? p.next! : p).needs) {
        const targetMoves = moving.has(need.name);
        const target = versionOf(need.name, targetMoves);
        if (target === undefined || takesVersion(need.range, target) !== false) continue;
        const was = versionOf(need.name, false)!;
        const misfitBefore = p.needs.some((n) => n.name === need.name && takesVersion(n.range, was) === false);
        const needsIt = `${p.name} ${version} needs ${need.name} ${need.range}`;
        if (moves && targetMoves) {
          // A release still built for the target's old version keeps the target back when the one before it would too.
          const stuck = takesVersion(need.range, was) === true && p.needs.some((n) => n.name === need.name && takesVersion(n.range, target) === false);
          both ??= stuck
            ? [need.name, { on: p.name, kind: "neededBy", why: `the newest ${p.name}, ${version}, needs ${need.name} ${need.range}` }]
            : [p.name, { on: need.name, kind: "needs", why: `it needs ${need.name} ${need.range}, and the newest is ${target}` }];
        } else if (moves && !(misfitBefore && !need.name.startsWith(SCOPE))) {
          moving.delete(p.name);
          waits.set(p.name, { on: need.name, kind: "needs", why: `it needs ${need.name} ${need.range}, which stays at ${target}` });
          dropped = true;
          break;
        } else if (targetMoves && !misfitBefore) {
          moving.delete(need.name);
          waits.set(need.name, { on: p.name, kind: "neededBy", why: `${p.name} stays at ${version} and needs ${need.name} ${need.range}` });
          dropped = true;
        } else misfits.push(`${needsIt}, and the app has ${target}`);
      }
    }
    if (dropped) continue;
    if (!both) return { moving, waits, misfits };
    // Two new releases that do not fit each other: the one that needs the other stays.
    moving.delete(both[0]);
    waits.set(...both);
  }
}

/** The waits that are not explained by another move that waits or is held back: what is really in the way. */
export function rootWaits(waits: ReadonlyMap<string, Wait>, held: ReadonlySet<string>): string[] {
  const roots = new Set<string>();
  for (const start of waits.keys()) {
    const seen = new Set<string>();
    let at = start;
    while (!seen.has(at)) {
      seen.add(at);
      const on = waits.get(at)!.on;
      if (held.has(on)) break;
      // The end of the chain, or a circle: then where it closes.
      if (!waits.has(on) || seen.has(on)) roots.add(at);
      if (!waits.has(on)) break;
      at = on;
    }
  }
  return [...roots];
}
