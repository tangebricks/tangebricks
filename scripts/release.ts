// pnpm release (story 6.1): cut a local release. It writes the catalog snapshot releases/v0.x.y.json (every brick's id,
// version and a content hash of its source, plus the catalogVersion Studio serves), commits it (signed off) together with
// the files `pnpm release:prepare` wrote for that version (story 6.7: the CHANGELOG.md notes, the regenerated README
// section and releases/v0.x.y.evidence.json), and makes an annotated tag v0.x.y on the commit. It never pushes a tag and
// never publishes to npm: pushing is the owner's own, separate step. `--publish-dry-run` (story 4.2) rehearses the
// package publish: it packs and checks every package on the publish list and publishes them to a throwaway local
// registry (http://127.0.0.1 only, the same publish `pnpm registry:check` runs), then removes it; nothing is written to the
// repository, committed or tagged.
//
// Run `pnpm release:prepare` for the same version first (scripts/release-prepare.ts) and review what it wrote.
//
//   pnpm release -- 0.4.0             the version to release (must be newer than every v0.x.y tag)
//   pnpm release -- --bump patch      or: the next patch (or minor, the default) after the newest v0.x.y tag
//   pnpm release -- --dry-run         print the snapshot it would write; nothing is written, committed or tagged
//   pnpm release -- --allow-branch    release from a branch other than main (refused by default)
//   pnpm release -- 0.5.0 --publish-dry-run   a dry run that also publishes the publish list to a local registry; an
//                                     unprepared version is warned about, not refused (nothing is released)
//
// It refuses a working tree with uncommitted changes other than the prepared files, a version release:prepare was not run
// for or whose prepared files are stale, an evidence snapshot with integrity errors or no verdicts (scripts/lib/
// release-notes.ts checkPreparedRelease; a failed release:check result in it is warned about loudly, not refused), a
// catalog.generated.ts that does not match the bricks (run `pnpm catalog:build` first), an existing tag or snapshot, and any version that is not
// v0.x.y or v0.x.y-rc.N. Story 4.5: it also refuses while any release-version package (the publish list's packages under
// packages/) is not at the release's version (`pnpm release:prepare` stamps them); --publish-dry-run only warns about it.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCatalog, renderCatalogSource } from "./build-catalog.ts";
import { releaseVersionPackages, releaseVersionProblems } from "./lib/npm-publish.ts";
import { CHANGELOG_FILE, README_FILE, checkPreparedRelease, evidenceSnapshotFile, preparedReleaseWarnings } from "./lib/release-notes.ts";

const repoRoot = resolve(import.meta.dirname, "..");

/** Where the snapshots live: releases/ at the repository root. */
export const RELEASES_DIR = "releases";
const CATALOG_SOURCE = join("packages", "assembler", "catalog.generated.ts");

/** One brick in a release: its id, version and the sha256 of its source files (paths and contents, line endings normalised). */
export interface ReleaseBrick {
  id: string;
  version: string;
  sourceHash: string;
}

export interface ReleaseSnapshot {
  release: string;
  /** The catalogVersion of the catalog this release ships (the one Studio serves and compares a deployed lock with). */
  catalogVersion: string;
  bricks: ReleaseBrick[];
}

/** Runs git in a folder and returns its standard output. */
export type GitRunner = (args: string[], cwd: string) => string;

export const runGit: GitRunner = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export class ReleaseRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReleaseRefusal";
  }
}

// Story 4.5: a release candidate v0.x.y-rc.N is a release too (its release-version packages publish under `next`).
const RELEASE_TAG = /^v0\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;

/** "0.4.0" or "v0.4.0" as the tag "v0.4.0" ("0.6.0-rc.1" as "v0.6.0-rc.1"); anything that is not v0.x.y[-rc.N] is refused. */
export function parseReleaseVersion(input: string): string {
  const tag = input.startsWith("v") ? input : `v${input}`;
  if (!RELEASE_TAG.test(tag)) throw new ReleaseRefusal(`"${input}" is not a release version: releases are v0.x.y or v0.x.y-rc.N`);
  return tag;
}

/** A tag's major, minor and patch, and its release-candidate number (Infinity for the release itself, after every rc). */
const parts = (tag: string) => {
  const m = RELEASE_TAG.exec(tag);
  return [0, Number(m?.[1] ?? 0), Number(m?.[2] ?? 0), m?.[3] === undefined ? Infinity : Number(m[3])] as [number, number, number, number];
};
const compareTags = (a: string, b: string) => {
  const [x, y] = [parts(a), parts(b)];
  // Infinity - Infinity is NaN: equal release parts compare as 0
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (x[3] === y[3] ? 0 : x[3] < y[3] ? -1 : 1);
};

/** The repository's release tags (v0.x.y and v0.x.y-rc.N only), oldest first. */
export function releaseTags(root: string, git: GitRunner = runGit): string[] {
  return git(["tag", "--list", "v*"], root)
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter((t) => RELEASE_TAG.test(t))
    .sort(compareTags);
}

/**
 * The next release after the newest tag: the next minor (x.y+1.0) or patch (x.y.z+1); v0.1.0 when there is none. After a
 * release candidate v0.x.y-rc.N it is that candidate's release, v0.x.y.
 */
export function nextReleaseVersion(tags: readonly string[], bump: "minor" | "patch" = "minor"): string {
  const newest = [...tags]
    .filter((t) => RELEASE_TAG.test(t))
    .sort(compareTags)
    .at(-1);
  if (!newest) return "v0.1.0";
  const [, minor, patch, rc] = parts(newest);
  if (rc !== Infinity) return `v0.${minor}.${patch}`;
  return bump === "patch" ? `v0.${minor}.${patch + 1}` : `v0.${minor + 1}.0`;
}

/** A release tag's version, without the "v" (the version its release-version packages carry). */
export const bareVersion = (release: string) => parseReleaseVersion(release).slice(1);

/** The package.json of every release-version package (story 4.5), repo-relative: `pnpm release:prepare` stamps them. */
export function releaseVersionManifests(root: string): string[] {
  return releaseVersionPackages(root).map((p) => `${p.dir}/package.json`);
}

/**
 * Story 4.5: every release-version package must carry the release's version (release:prepare stamps it), so nothing is
 * released or rehearsed at 0.0.0 or at an older version.
 */
export function assertReleaseVersionsStamped(root: string, release: string): void {
  const problems = releaseVersionProblems(releaseVersionPackages(root), bareVersion(release));
  if (problems.length > 0)
    throw new ReleaseRefusal(
      `the release-version packages are not at ${bareVersion(release)}; run pnpm release:prepare -- ${bareVersion(release)} first (it stamps them):\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
}

/** The sha256 of a brick's tracked source files: each file's path and the sha256 of its text (LF line endings), sorted by path. */
export function brickSourceHash(root: string, id: string, git: GitRunner = runGit): string {
  const files = git(["ls-files", "-z", "--", `bricks/${id}`], root)
    .split("\0")
    .filter((f) => f.length > 0)
    .sort();
  const hash = createHash("sha256");
  for (const file of files) {
    const full = join(root, file);
    // a tracked file deleted in the working tree is not part of the source
    if (!existsSync(full)) continue;
    const text = readFileSync(full).toString("binary").replace(/\r\n/g, "\n");
    hash.update(`${file}\0${createHash("sha256").update(text, "binary").digest("hex")}\n`);
  }
  return hash.digest("hex");
}

/** The snapshot of the bricks in `root` as release `release`. Deterministic: the same tree always gives the same text. */
export function buildReleaseSnapshot(root: string, release: string, git: GitRunner = runGit): ReleaseSnapshot {
  const catalog = buildCatalog(root);
  const bricksDir = join(root, "bricks");
  const ids = existsSync(bricksDir) ? readdirSync(bricksDir).filter((d) => existsSync(join(bricksDir, d, "brick.manifest.json"))) : [];
  const bricks = ids
    .map((dir) => {
      const manifest = JSON.parse(readFileSync(join(bricksDir, dir, "brick.manifest.json"), "utf8")) as { id: string; version: string };
      return { id: manifest.id, version: manifest.version, sourceHash: brickSourceHash(root, dir, git) };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { release: parseReleaseVersion(release), catalogVersion: catalog.catalogVersion ?? "", bricks };
}

export function renderReleaseSnapshot(snapshot: ReleaseSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

/** A snapshot written by `pnpm release`, read back (refuses a file that is not one). */
export function readReleaseSnapshot(path: string): ReleaseSnapshot {
  const data = JSON.parse(readFileSync(path, "utf8")) as Partial<ReleaseSnapshot>;
  if (typeof data.release !== "string" || typeof data.catalogVersion !== "string" || !Array.isArray(data.bricks))
    throw new ReleaseRefusal(`${path} is not a release snapshot`);
  return data as ReleaseSnapshot;
}

/** Which bricks moved between two snapshots: a new version, or the same version with other source (never a silent change). */
export function diffReleaseSnapshots(
  a: ReleaseSnapshot,
  b: ReleaseSnapshot,
): Array<{ id: string; from: string | null; to: string | null; sourceChanged: boolean }> {
  const before = new Map(a.bricks.map((x) => [x.id, x]));
  const after = new Map(b.bricks.map((x) => [x.id, x]));
  const out: Array<{ id: string; from: string | null; to: string | null; sourceChanged: boolean }> = [];
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const x = before.get(id);
    const y = after.get(id);
    if (x && y && x.version === y.version && x.sourceHash === y.sourceHash) continue;
    out.push({ id, from: x?.version ?? null, to: y?.version ?? null, sourceChanged: x?.sourceHash !== y?.sourceHash });
  }
  return out;
}

export interface CutReleaseOptions {
  root?: string;
  /** The version to release ("0.4.0" or "v0.4.0"); without it, the next `bump` after the newest tag. */
  version?: string;
  bump?: "minor" | "patch";
  dryRun?: boolean;
  /** Release from a branch other than main (`--allow-branch`); without it any other branch is refused. */
  allowBranch?: boolean;
  /**
   * Story 4.2 (`--publish-dry-run`): a dry run ahead of the package publish rehearsal (publishDryRun). A version
   * release:prepare was not run for is a warning, not a refusal: nothing is released, and the real cut still refuses it.
   */
  publishDryRun?: boolean;
  git?: GitRunner;
}

export interface CutReleaseResult {
  release: string;
  snapshotPath: string;
  snapshot: ReleaseSnapshot;
  committed: boolean;
  tagged: boolean;
  /** Not refused, but said loudly: the prepared release:check result failed (story 6.7). */
  warnings: string[];
}

/**
 * The release to cut or prepare in `root`: `version`, or the next `bump` after the newest tag. Refuses an existing tag, a
 * version not newer than the newest tag and an existing catalog snapshot.
 */
export function resolveRelease(root: string, options: { version?: string; bump?: "minor" | "patch" }, git: GitRunner = runGit): string {
  const tags = releaseTags(root, git);
  const release = options.version ? parseReleaseVersion(options.version) : nextReleaseVersion(tags, options.bump ?? "minor");
  if (tags.includes(release)) throw new ReleaseRefusal(`tag ${release} already exists`);
  const newest = tags.at(-1);
  if (newest && compareTags(release, newest) <= 0) throw new ReleaseRefusal(`${release} is not newer than the newest release ${newest}`);
  if (existsSync(join(root, RELEASES_DIR, `${release}.json`))) throw new ReleaseRefusal(`${RELEASES_DIR}/${release}.json already exists`);
  return release;
}

/** Releases are cut from main unless `allowBranch` (`--allow-branch`). */
export function assertReleaseBranch(root: string, allowBranch: boolean | undefined, git: GitRunner = runGit): void {
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], root).trim();
  if (branch !== "main" && allowBranch !== true)
    throw new ReleaseRefusal(`releases are cut from main, and this is "${branch}"; switch to main, or pass --allow-branch to release from it anyway`);
}

/** The paths `git status` reports as changed or untracked (each untracked file listed, not its folder). */
export function changedPaths(root: string, git: GitRunner = runGit): string[] {
  return git(["status", "--porcelain", "--untracked-files=all"], root)
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => l.slice(3).replace(/^"(.*)"$/, "$1"));
}

/** The release ships the catalog Studio serves: the generated catalog must be the bricks' own. */
export function assertCatalogBuilt(root: string): void {
  const catalogPath = join(root, CATALOG_SOURCE);
  const built = renderCatalogSource(buildCatalog(root));
  if (!existsSync(catalogPath) || readFileSync(catalogPath, "utf8").replace(/\r\n/g, "\n") !== built)
    throw new ReleaseRefusal(`${CATALOG_SOURCE.replace(/\\/g, "/")} does not match the bricks: run pnpm catalog:build and commit it first`);
}

/**
 * The files `pnpm release:prepare` writes for `release` (README.md only when the repository has one, and the
 * release-version packages' package.json, story 4.5).
 */
export function preparedFiles(root: string, release: string): string[] {
  return [CHANGELOG_FILE, ...(existsSync(join(root, README_FILE)) ? [README_FILE] : []), evidenceSnapshotFile(release), ...releaseVersionManifests(root)];
}

/**
 * Cuts one release in `root`: the catalog snapshot, a signed-off commit of it with the files `pnpm release:prepare` wrote
 * for the release, and a local annotated tag. Nothing is pushed.
 */
export function cutRelease(options: CutReleaseOptions = {}): CutReleaseResult {
  const root = resolve(options.root ?? repoRoot);
  const git = options.git ?? runGit;
  const release = resolveRelease(root, options, git);
  const snapshotPath = join(root, RELEASES_DIR, `${release}.json`);
  const prepared = preparedFiles(root, release);
  const dryRun = options.dryRun === true || options.publishDryRun === true;
  if (!dryRun) {
    assertReleaseBranch(root, options.allowBranch, git);
    const others = changedPaths(root, git).filter((p) => !prepared.includes(p));
    if (others.length > 0)
      throw new ReleaseRefusal(
        `the working tree has uncommitted changes besides the files release:prepare wrote; commit or stash them before a release:\n${others.join("\n")}`,
      );
  }
  assertCatalogBuilt(root);
  // Story 4.5: the cut (and its --dry-run) refuses release-version packages not at the release's version; the publish
  // dry run on an unprepared version only warns, as for the other prepared files, and publishes what they carry.
  if (!options.publishDryRun) assertReleaseVersionsStamped(root, release);
  const unstamped = releaseVersionProblems(releaseVersionPackages(root), bareVersion(release));
  const problems = [...checkPreparedRelease(root, release, git), ...unstamped.map((p) => `${p} (pnpm release:prepare -- ${bareVersion(release)} stamps it)`)];
  const unprepared = problems.length > 0 ? `${release} is not prepared:\n${problems.map((p) => `  - ${p}`).join("\n")}` : undefined;
  if (unprepared && !options.publishDryRun) throw new ReleaseRefusal(unprepared);
  const snapshot = buildReleaseSnapshot(root, release, git);
  const warnings = unprepared ? [`${unprepared}\n(the publish dry run goes on; the real release refuses this)`] : preparedReleaseWarnings(root, release);
  if (dryRun) return { release, snapshotPath, snapshot, committed: false, tagged: false, warnings };
  const file = `${RELEASES_DIR}/${release}.json`;
  const files = [file, ...prepared];
  mkdirSync(join(root, RELEASES_DIR), { recursive: true });
  writeFileSync(snapshotPath, renderReleaseSnapshot(snapshot));
  try {
    git(["add", "--", ...files], root);
    git(["commit", "-s", "-q", "-m", `Release ${release}`, "--", ...files], root);
  } catch (error) {
    // No half-cut release: everything is taken back out of the index, and the snapshot out of the tree. The prepared
    // files stay as release:prepare wrote them (uncommitted), for another try.
    try {
      git(["reset", "-q", "--", ...files], root);
    } catch {
      // nothing was staged
    }
    rmSync(snapshotPath, { force: true });
    throw new ReleaseRefusal(`the release commit failed, so nothing was released (the snapshot was removed): ${messageOf(error)}`);
  }
  try {
    git(["tag", "-a", release, "-m", `Release ${release}`], root);
  } catch (error) {
    const commit = git(["rev-parse", "HEAD"], root).trim();
    throw new ReleaseRefusal(
      [
        `the release commit ${commit} was made, but tagging it failed: ${messageOf(error)}`,
        `To finish the release:  git tag -a ${release} -m "Release ${release}" ${commit}`,
        `To undo it instead:     git reset --soft HEAD~1 && git restore --staged ${files.join(" ")} && rm ${file}`,
      ].join("\n"),
    );
  }
  return { release, snapshotPath, snapshot, committed: true, tagged: true, warnings };
}

/** What a package publish rehearsal published, and where. */
export interface PublishDryRunResult {
  registry: string;
  packages: Array<{ name: string; version: string }>;
}

/** Publishes `root`'s publish list to a local registry kept under `work`, then stops it. */
export type LocalPublisher = (work: string, root: string) => Promise<PublishDryRunResult>;

/** The publish `pnpm registry:check` runs (scripts/registry-check.ts publishLocally), its registry stopped afterwards. */
const publishWithRegistryCheck: LocalPublisher = async (work, root) => {
  const { publishLocally } = await import("./registry-check.ts");
  const { registry, packages } = await publishLocally(work, root);
  await registry.stop();
  return { registry: registry.url, packages: packages.map((p) => ({ name: p.name, version: p.version })) };
};

/** The repository's state a publish rehearsal must leave as it was: the working tree, HEAD and the tags. */
function treeState(root: string, git: GitRunner): string {
  return [changedPaths(root, git).join("\n"), git(["rev-parse", "HEAD"], root).trim(), git(["tag", "--list"], root).trim()].join("\n--\n");
}

/**
 * `--publish-dry-run` (story 4.2): packs, checks and publishes every package on the publish list to a local registry in
 * a temp folder outside the repository, then removes the folder. Refuses afterwards if the working tree, HEAD or the tags
 * changed (pack's dist/ folders are ignored by git). Never publishes to npm: the publish refuses any registry that is not
 * http://127.0.0.1:<port>/.
 */
export async function publishDryRun(root: string, publisher: LocalPublisher = publishWithRegistryCheck, git: GitRunner = runGit): Promise<PublishDryRunResult> {
  const before = treeState(root, git);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "px-release-publish-")));
  let result: PublishDryRunResult;
  try {
    const rel = relative(root, work);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new ReleaseRefusal(`${work} must be outside the repository`);
    result = await publisher(work, root);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (treeState(root, git) !== before) throw new ReleaseRefusal("the publish dry run changed the working tree, HEAD or the tags");
  return result;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).trim().split("\n")[0] ?? "";

async function main(argv: string[]): Promise<number> {
  const bumpAt = argv.indexOf("--bump");
  const bump = bumpAt >= 0 ? argv[bumpAt + 1] : undefined;
  if (bump !== undefined && bump !== "minor" && bump !== "patch") {
    console.error("--bump must be minor or patch");
    return 2;
  }
  const version = argv.find((a, i) => !a.startsWith("--") && argv[i - 1] !== "--bump");
  const publish = argv.includes("--publish-dry-run");
  try {
    const res = cutRelease({
      ...(version ? { version } : {}),
      ...(bump ? { bump } : {}),
      dryRun: argv.includes("--dry-run"),
      publishDryRun: publish,
      allowBranch: argv.includes("--allow-branch"),
    });
    if (res.warnings.length > 0) {
      console.warn("");
      console.warn("WARNING ".repeat(8).trim());
      for (const line of res.warnings) console.warn(line);
      if (!publish) console.warn("The release was not refused for this; label those runs stale (pnpm readme:generate) or re-run them before publishing.");
      console.warn("");
    }
    if (publish) {
      const published = await publishDryRun(repoRoot);
      console.log(
        `publish dry run for ${res.release}: ${published.packages.length} packages packed, checked and published to a local registry (${published.registry}), since removed: ${published.packages.map((p) => `${p.name}@${p.version}`).join(", ")}`,
      );
      console.log("nothing was published to npm, and nothing was written, committed or tagged");
    } else if (!res.committed) {
      process.stdout.write(renderReleaseSnapshot(res.snapshot));
      console.log(`dry run: ${res.release} would be tagged; nothing was written, committed or tagged`);
    } else {
      console.log(
        `${res.release}: wrote ${RELEASES_DIR}/${res.release}.json (${res.snapshot.bricks.length} bricks), committed it with the prepared notes and evidence snapshot, and tagged ${res.release} locally.`,
      );
      console.log(`Nothing was pushed. To publish the tag: git push origin ${res.release}`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(await main(process.argv.slice(2)));
}
