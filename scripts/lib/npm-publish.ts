// Story 4.5: the first real npm publish (scripts/npm-publish.ts, `pnpm release:publish`). This module is the logic, with
// no npm and no network of its own: the caller passes the registry fetch and the npm publish, so the tests run it against
// a fake registry and a fake npm.
//
// - The registry guard: a local registry (http://127.0.0.1:<port>/, the Verdaccio rehearsal) is the default; the real
//   registry is used only when named exactly (https://registry.npmjs.org/) and only under GITHUB_ACTIONS=true, which is
//   the release workflow (.github/workflows/release.yml).
// - The release-version packages: the publish list's packages under packages/ (sdk, telemetry, cli, create, mcp-server,
//   assembler, blueprint, runtime, core-nodes, gateway-adapters). They carry the release's version, which
//   `pnpm release:prepare` stamps; bricks keep their own versions (epic decision 2026-12-02).
// - The dist-tag: a pre-release version (0.6.0-rc.1) is published under `next`; so is a package whose packed
//   @tangebricks peers name a pre-release (a brick peering `^0.7.0-rc.1`), so a default install never resolves a brick
//   whose peer has no `latest`; any other under `latest`. On a package's first publish npm also points `latest` at it.
// - Re-runs: before anything is published, every package is looked up. A version npm does not have is published; one it
//   has is skipped only when its published files match the local pack byte for byte (package.json compared as JSON). The
//   one exception (owner decision, story 4.5): when the only difference is in package.json, and it is only @tangebricks
//   ranges in `dependencies` or `peerDependencies`, each published range accepting the local version of that package in
//   this run (semver), it is unchanged and skipped too. Any other same-version difference fails the whole run, naming
//   the package: bump its version. Nothing is published then. So does a same-version package this run would publish
//   under `latest` while npm's `latest` for it is missing or older ("stuck under next"): dist-tags are never moved.
// - Every package is uploaded first, then all are confirmed: the packument must list each version (with a provenance
//   attestation when provenance is on) and its tarball must hold exactly the local files. The check retries while the
//   registry lags (packument or tarball), up to one shared deadline: a new package took about 5 minutes to show on npm.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import semver from "semver";
import { computePublishList, readBrickTiers, readWorkspace } from "./publish-list.ts";
import { assertLocalRegistry, readTarball } from "./registry-tracer.ts";

/** The real npm registry, spelled the one way `--registry` accepts it. */
export const NPM_REGISTRY = "https://registry.npmjs.org/";

/** The folder whose publish-list packages carry the release's version (the rest are bricks, at their own versions). */
const RELEASE_VERSION_DIR = "packages/";

export class PublishRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishRefusal";
  }
}

/**
 * Which registry a publish may go to: "local" for http://127.0.0.1:<port>/; "npm" for exactly https://registry.npmjs.org/
 * and only when GITHUB_ACTIONS is "true" (the release workflow). Anything else is refused.
 */
export function assertPublishRegistry(url: string, env: NodeJS.ProcessEnv): "local" | "npm" {
  if (url === NPM_REGISTRY) {
    if (env.GITHUB_ACTIONS !== "true")
      throw new PublishRefusal(
        `refusing to publish to ${NPM_REGISTRY} outside the release workflow (GITHUB_ACTIONS is not "true"): the real registry is published to only by .github/workflows/release.yml, from the owner's tag`,
      );
    return "npm";
  }
  try {
    assertLocalRegistry(url);
  } catch {
    throw new PublishRefusal(`refusing to publish to ${url}: only ${NPM_REGISTRY} (from the release workflow) or a local registry (http://127.0.0.1:<port>/)`);
  }
  return "local";
}

/** Whether version `a` (x.y.z, any pre-release part ignored) is at least `b`. */
export function atLeast(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split("-")[0]!.split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) > (y![i] ?? 0);
  return true;
}

/** Whether a semver version is a pre-release (has a `-...` part before any build metadata). */
function isPrerelease(version: string): boolean {
  return /^\d+\.\d+\.\d+-/.test(version);
}

/**
 * Whether a range, as written, names a pre-release version (`^0.7.0-rc.1`). Read from the text, not semver's parsed
 * comparators: those add a `-0` bound of their own to every caret range (`^0.6.0` is `>=0.6.0 <0.7.0-0`).
 */
export function rangeNamesPrerelease(range: string): boolean {
  return /\d+\.\d+\.\d+-[0-9A-Za-z]/.test(range);
}

/** The @tangebricks entries of a manifest section. */
function firstPartyRanges(section: unknown): Record<string, string> {
  if (!section || typeof section !== "object") return {};
  return Object.fromEntries(
    Object.entries(section as Record<string, unknown>).filter(([name, range]) => name.startsWith("@tangebricks/") && typeof range === "string"),
  ) as Record<string, string>;
}

/**
 * The dist-tag a package is published under: `next` for a pre-release version, or when any of its @tangebricks peers
 * (`peers`, the packed peerDependencies) names a pre-release; `latest` otherwise.
 */
export function distTagFor(version: string, peers: Record<string, string> = {}): "next" | "latest" {
  if (isPrerelease(version)) return "next";
  return Object.values(firstPartyRanges(peers)).some(rangeNamesPrerelease) ? "next" : "latest";
}

/** The packed peerDependencies of a package (from its staged package.json). */
function peersOf(pkg: LocalPackage): Record<string, string> {
  const raw = pkg.files.get("package.json");
  if (!raw) return {};
  try {
    return firstPartyRanges((JSON.parse(raw.toString("utf8")) as { peerDependencies?: unknown }).peerDependencies);
  } catch {
    return {};
  }
}

/** The manifest sections whose @tangebricks ranges may differ between a published and a local same-version package. */
const RANGE_SECTIONS = ["dependencies", "peerDependencies"] as const;

/**
 * The range-only rule (story 4.5): why a same-version package.json that differs from the published one is not just
 * @tangebricks ranges that still accept this run's versions. Empty when it is (the package counts as unchanged). Both
 * manifests must be equal once those ranges are set aside, name the same @tangebricks packages in each section, and every
 * published range must accept the local version of its package in this run (`localVersions`).
 */
export function rangeOnlyProblems(local: unknown, published: unknown, localVersions: ReadonlyMap<string, string>): string[] {
  if (!local || typeof local !== "object" || !published || typeof published !== "object") return ["package.json is not a JSON object"];
  const strip = (manifest: Record<string, unknown>) => {
    const out: Record<string, unknown> = { ...manifest };
    for (const section of RANGE_SECTIONS) {
      const value = manifest[section];
      if (!value || typeof value !== "object") continue;
      const rest = Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([name]) => !name.startsWith("@tangebricks/")));
      if (Object.keys(rest).length > 0) out[section] = rest;
      else delete out[section];
    }
    return out;
  };
  const [l, p] = [local as Record<string, unknown>, published as Record<string, unknown>];
  if (canonical(strip(l)) !== canonical(strip(p))) return ["package.json differs in more than @tangebricks ranges"];
  const problems: string[] = [];
  for (const section of RANGE_SECTIONS) {
    const [mine, theirs] = [firstPartyRanges(l[section]), firstPartyRanges(p[section])];
    const names = [...new Set([...Object.keys(mine), ...Object.keys(theirs)])].sort();
    for (const name of names) {
      if (!(name in mine) || !(name in theirs)) {
        problems.push(`${section} ${name} is ${name in mine ? "new" : "gone"}`);
        continue;
      }
      const version = localVersions.get(name);
      if (version === undefined) problems.push(`${section} ${name}: not published in this run, so its range cannot be checked`);
      else if (!semver.satisfies(version, theirs[name]!)) problems.push(`${section} ${name}: the published range ${theirs[name]} does not accept ${version}`);
    }
  }
  return problems;
}

export interface ReleaseVersionPackage {
  name: string;
  /** Repo-relative folder, forward slashes. */
  dir: string;
  version: string;
}

/**
 * The publish list's packages that carry the release's version (those under packages/), with their versions now. A
 * repository without evidence/brick-tiers.json lists only the publish roots it has; one with no packages/ has none.
 */
export function releaseVersionPackages(root: string): ReleaseVersionPackage[] {
  const tiers = existsSync(join(root, "evidence", "brick-tiers.json")) ? readBrickTiers(root) : [];
  return computePublishList(readWorkspace(root), tiers)
    .packages.filter((p) => p.dir.startsWith(RELEASE_VERSION_DIR))
    .map((p) => {
      const manifest = JSON.parse(readFileSync(join(root, p.dir, "package.json"), "utf8")) as { version?: string };
      return { name: p.name, dir: p.dir, version: String(manifest.version ?? "") };
    });
}

/** Each release-version package not at `version` (bare, no "v"), as a sentence; empty when all are. */
export function releaseVersionProblems(packages: readonly ReleaseVersionPackage[], version: string): string[] {
  return packages.filter((p) => p.version !== version).map((p) => `${p.name} (${p.dir}) is at ${p.version}, not the release version ${version}`);
}

/** `text` with the top-level `"version": "..."` of a package.json set to `version`; the rest of the text is kept as it is. */
export function setManifestVersion(text: string, version: string): string {
  const parsed = JSON.parse(text) as { version?: unknown };
  if (typeof parsed.version !== "string") throw new Error("the package.json has no version");
  const pattern = /^(\s{2}"version"\s*:\s*")[^"]*(")/m;
  if (!pattern.test(text)) throw new Error('the package.json has no top-level "version" line');
  const out = text.replace(pattern, `$1${version}$2`);
  if ((JSON.parse(out) as { version?: unknown }).version !== version) throw new Error("the package.json version line is not the top-level version");
  return out;
}

/** Every file under `dir`, keyed by its path relative to `dir` with forward slashes. */
export function readFolderFiles(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.set(relative(dir, full).split("\\").join("/"), readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

/** JSON with its object keys sorted, so two manifests that differ only in key order compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/**
 * The paths whose content differs between the local pack and what the registry holds (missing on either side included),
 * sorted. Every file is compared byte for byte, except package.json, compared as JSON (key order aside).
 */
export function fileDifferences(local: ReadonlyMap<string, Buffer>, published: ReadonlyMap<string, Buffer>): string[] {
  const out: string[] = [];
  for (const path of [...new Set([...local.keys(), ...published.keys()])].sort()) {
    const a = local.get(path);
    const b = published.get(path);
    if (!a || !b) {
      out.push(`${path} (${a ? "not in the published package" : "only in the published package"})`);
      continue;
    }
    if (path === "package.json") {
      let same = false;
      try {
        same = canonical(JSON.parse(a.toString("utf8"))) === canonical(JSON.parse(b.toString("utf8")));
      } catch {
        same = false;
      }
      if (!same) out.push(path);
    } else if (!a.equals(b)) out.push(path);
  }
  return out;
}

/** One packed and staged package, as it is about to be published. */
export interface LocalPackage {
  name: string;
  version: string;
  /** The staged folder `npm publish` runs in. */
  stage: string;
  /** The staged folder's files (what the published tarball must hold). */
  files: ReadonlyMap<string, Buffer>;
}

/** The registry's view of one version: absent, published with these files, and its packument entry. */
interface PublishedVersion {
  dist?: { tarball?: string; attestations?: { url?: string; provenance?: { predicateType?: string } } };
}

type RegistryFetch = (url: string) => Promise<Response>;

/** The packument URL of a (scoped) package on `registry`. */
function packumentUrl(registry: string, name: string): string {
  return `${registry.endsWith("/") ? registry : `${registry}/`}${name.replace("/", "%2f")}`;
}

/**
 * The version's packument entry and the package's `latest` dist-tag, or undefined when the registry has neither the
 * package nor the version.
 */
async function publishedVersion(
  fetcher: RegistryFetch,
  registry: string,
  name: string,
  version: string,
): Promise<{ entry: PublishedVersion; latest: string | undefined } | undefined> {
  const res = await fetcher(packumentUrl(registry, name));
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`the registry answered ${res.status} for ${name}`);
  const packument = (await res.json()) as { versions?: Record<string, PublishedVersion>; "dist-tags"?: Record<string, string> };
  const entry = packument.versions?.[version];
  return entry ? { entry, latest: packument["dist-tags"]?.latest } : undefined;
}

/**
 * Story 4.5, "stuck under next" (owner, 2026-12-09): why a same-version package npm already has cannot be skipped
 * although its content is unchanged. This run would publish it under `latest`, but npm's `latest` for it is missing or
 * an older version (it went out under `next` during a pre-release), and the workflow never moves dist-tags. Undefined
 * when `latest` is this version or newer, or when this run would publish it under `next` anyway.
 */
export function stuckUnderNext(version: string, distTag: "next" | "latest", latest: string | undefined): string | undefined {
  if (distTag !== "latest") return undefined;
  if (latest !== undefined && semver.valid(latest) && semver.gte(latest, version)) return undefined;
  return `on npm but not under latest (latest is ${latest ?? "not set"})`;
}

/** The files of the version's published tarball. Refuses a tarball that is not on the registry's own host. */
async function publishedFiles(fetcher: RegistryFetch, registry: string, name: string, entry: PublishedVersion): Promise<Map<string, Buffer>> {
  const tarball = entry.dist?.tarball;
  if (!tarball) throw new Error(`the registry lists ${name} with no tarball`);
  if (new URL(tarball).origin !== new URL(registry).origin)
    throw new Error(`the registry lists ${name}'s tarball on another host (${new URL(tarball).origin})`);
  const res = await fetcher(tarball);
  if (!res.ok) throw new Error(`fetching ${name}'s tarball answered ${res.status}`);
  return readTarball(Buffer.from(await res.arrayBuffer()));
}

type PackageState = { state: "absent" } | { state: "identical"; rangesOnly?: boolean } | { state: "different"; paths: string[]; reason?: string };

/**
 * Where one local package stands on the registry: not there, there with the same files (or the same but for
 * @tangebricks ranges that accept this run's versions), or there with other files.
 */
async function packageState(fetcher: RegistryFetch, registry: string, pkg: LocalPackage, localVersions: ReadonlyMap<string, string>): Promise<PackageState> {
  const found = await publishedVersion(fetcher, registry, pkg.name, pkg.version);
  if (!found) return { state: "absent" };
  const published = await publishedFiles(fetcher, registry, pkg.name, found.entry);
  const paths = fileDifferences(pkg.files, published);
  const stuck = stuckUnderNext(pkg.version, distTagFor(pkg.version, peersOf(pkg)), found.latest);
  if (paths.length === 0) return stuck ? { state: "different", paths: [], reason: stuck } : { state: "identical" };
  if (paths.length === 1 && paths[0] === "package.json") {
    let problems: string[];
    try {
      problems = rangeOnlyProblems(
        JSON.parse(pkg.files.get("package.json")!.toString("utf8")),
        JSON.parse(published.get("package.json")!.toString("utf8")),
        localVersions,
      );
    } catch {
      problems = ["package.json is not valid JSON"];
    }
    if (problems.length === 0) return stuck ? { state: "different", paths: [], reason: stuck } : { state: "identical", rangesOnly: true };
    return { state: "different", paths: [`package.json (${problems.join("; ")})`] };
  }
  return { state: "different", paths };
}

/** The refusal for a same-version package whose content changed (the wording of release.ts diffReleaseSnapshots' "same version, other source"). */
function bumpMessage(pkg: { name: string; version: string }, paths: readonly string[], reason?: string): string {
  if (reason) return `${pkg.name}@${pkg.version} is ${reason}: bump its version`;
  const shown = paths.slice(0, 8).join(", ");
  return `${pkg.name}@${pkg.version} is already on the registry with other content (same version, other source: ${shown}${paths.length > 8 ? `, and ${paths.length - 8} more` : ""}): bump its version`;
}

/** Runs `npm publish` in a staged folder with these flags; its exit status and output. */
export type NpmPublisher = (pkg: LocalPackage, args: string[]) => { status: number | null; out: string };

export interface PublishOptions {
  registry: string;
  /** The packages, in dependency order (the publish list's order). */
  packages: readonly LocalPackage[];
  fetch: RegistryFetch;
  npmPublish: NpmPublisher;
  /** `--provenance` on every publish, and a provenance attestation required afterwards (the real registry). */
  provenance: boolean;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  /** How long to wait for a published version to show in the packument (the registry's cache can lag). */
  confirmTimeoutMs?: number;
  confirmIntervalMs?: number;
}

export interface PublishOutcome {
  name: string;
  version: string;
  distTag: "next" | "latest";
  action: "published" | "skipped";
}

/** The `npm publish` flags for one package, under `distTag`. */
export function publishArgs(registry: string, distTag: "next" | "latest", provenance: boolean): string[] {
  return ["publish", "--ignore-scripts", "--access", "public", "--tag", distTag, "--registry", registry, ...(provenance ? ["--provenance"] : [])];
}

/** Why `pkg` is not confirmed on the registry yet (undefined once it is); throws when its tarball differs. */
async function confirmProblem(options: PublishOptions, pkg: LocalPackage): Promise<string | undefined> {
  let problem: string | undefined;
  const found = await publishedVersion(options.fetch, options.registry, pkg.name, pkg.version).catch((e: Error) => {
    problem = e.message;
    return undefined;
  });
  if (!found) return problem ?? "the registry does not list it";
  const entry = found.entry;
  if (options.provenance && !entry.dist?.attestations?.provenance) return "the registry lists it with no provenance attestation";
  // The tarball can lag the packument too: a fetch error is retried like a missing version.
  const files = await publishedFiles(options.fetch, options.registry, pkg.name, entry).catch((e: Error) => {
    problem = e.message;
    return undefined;
  });
  if (!files) return problem ?? "the registry did not serve its tarball";
  const paths = fileDifferences(pkg.files, files);
  if (paths.length > 0)
    throw new Error(`${pkg.name}@${pkg.version} was published, but the registry's tarball differs from the local pack: ${paths.join(", ")}`);
  return undefined;
}

/**
 * Waits until the registry lists every one of `published` (with an attestation when `provenance`) holding exactly its
 * files, up to one shared deadline. Logs each as it is confirmed; names every one still unconfirmed at the deadline.
 * A brand-new package name took about 5 minutes to show on npm (v0.6.0-rc.1), hence 20 minutes by default, shared.
 */
async function confirmPublished(options: PublishOptions, published: readonly LocalPackage[]): Promise<void> {
  const timeout = options.confirmTimeoutMs ?? 1_200_000;
  const interval = options.confirmIntervalMs ?? 10_000;
  const started = Date.now();
  let pending = [...published];
  const problems = new Map<string, string>();
  for (let attempt = 0; pending.length > 0; attempt++) {
    if (attempt > 0) {
      if (Date.now() - started >= timeout) break;
      await options.sleep(interval);
    }
    const still: LocalPackage[] = [];
    for (const pkg of pending) {
      const problem = await confirmProblem(options, pkg);
      if (problem === undefined) {
        options.log(`${pkg.name}@${pkg.version}: confirmed${options.provenance ? " (provenance attestation present)" : ""}`);
        continue;
      }
      problems.set(pkg.name, problem);
      still.push(pkg);
    }
    pending = still;
  }
  if (pending.length === 0) return;
  const lines = pending.map((pkg) => `${pkg.name}@${pkg.version} was published, but could not be confirmed: ${problems.get(pkg.name)}`);
  throw new Error(`${lines.join("\n  ")}\n  (once npm lists them, a re-run skips them as already published with the same files)`);
}

/**
 * Publishes `packages` to `registry` in order. Every package is looked up first: a version with other content fails the
 * run before anything is published; an identical one is skipped; the rest are uploaded, then all confirmed together
 * (npm can take minutes to list a new version). The first failed upload stops the uploads, after the ones before it are
 * confirmed; running it again resumes (what was published is identical, so skipped).
 */
export async function publishPackages(options: PublishOptions): Promise<PublishOutcome[]> {
  const localVersions = new Map(options.packages.map((p) => [p.name, p.version]));
  const states: PackageState[] = [];
  for (const pkg of options.packages) states.push(await packageState(options.fetch, options.registry, pkg, localVersions));
  const conflicts = options.packages.flatMap((pkg, i) => {
    const s = states[i]!;
    return s.state === "different" ? [bumpMessage(pkg, s.paths, s.reason)] : [];
  });
  if (conflicts.length > 0) throw new PublishRefusal(`nothing was published:\n  ${conflicts.join("\n  ")}`);

  const out: PublishOutcome[] = [];
  const uploaded: LocalPackage[] = [];
  for (const [i, pkg] of options.packages.entries()) {
    const distTag = distTagFor(pkg.version, peersOf(pkg));
    const state = states[i]!;
    if (state.state === "identical") {
      options.log(
        `${pkg.name}@${pkg.version}: already on the registry with the same files${state.rangesOnly ? " (but for @tangebricks ranges that accept this run's versions)" : ""}, skipped`,
      );
      out.push({ name: pkg.name, version: pkg.version, distTag, action: "skipped" });
      continue;
    }
    options.log(`${pkg.name}@${pkg.version}: publishing under "${distTag}"${options.provenance ? " with provenance" : ""}`);
    const run = options.npmPublish(pkg, publishArgs(options.registry, distTag, options.provenance));
    if (run.status !== 0) {
      const failure = `npm publish of ${pkg.name}@${pkg.version} exited ${run.status}; nothing after it was published:\n${run.out.slice(-2000)}`;
      // what was uploaded before it is still confirmed, so a re-run finds it on npm and skips it
      await confirmPublished(options, uploaded).catch((e: Error) => options.log(e.message));
      throw new Error(failure);
    }
    options.log(`${pkg.name}@${pkg.version}: uploaded`);
    uploaded.push(pkg);
    out.push({ name: pkg.name, version: pkg.version, distTag, action: "published" });
  }
  await confirmPublished(options, uploaded);
  return out;
}
