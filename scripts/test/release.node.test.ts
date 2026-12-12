import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { buildCatalog, renderCatalogSource } from "../build-catalog.ts";
import {
  ReleaseRefusal,
  brickSourceHash,
  buildReleaseSnapshot,
  cutRelease,
  diffReleaseSnapshots,
  nextReleaseVersion,
  parseReleaseVersion,
  publishDryRun,
  readReleaseSnapshot,
  releaseTags,
  renderReleaseSnapshot,
  runGit,
} from "../release.ts";
import type { CutReleaseOptions, GitRunner } from "../release.ts";
import { prepareRelease } from "../release-prepare.ts";

// Story 6.1: `pnpm release`. Every test that tags runs in its own throwaway repository under the OS temp folder, never in
// this one, and nothing is ever pushed (the repositories have no remote). Story 6.7: a release is prepared first
// (`pnpm release:prepare`); scripts/test/release-prepare.node.test.ts covers the notes and the evidence snapshot.

const repoRoot = resolve(import.meta.dirname, "..", "..");
const BRICKS = ["audit-trail", "feature-flags"];
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A throwaway repository holding copies of two real bricks and their generated catalog, committed. */
function fixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "px-release-"));
  dirs.push(root);
  for (const id of BRICKS) {
    cpSync(join(repoRoot, "bricks", id), join(root, "bricks", id), {
      recursive: true,
      filter: (src) => !/[\\/](node_modules|dist|coverage)([\\/]|$)/.test(src),
    });
  }
  mkdirSync(join(root, "packages", "assembler"), { recursive: true });
  writeFileSync(join(root, "packages", "assembler", "catalog.generated.ts"), renderCatalogSource(buildCatalog(root)));
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n- the fixture.\n");
  // a release needs verdicts to snapshot (story 6.7)
  mkdirSync(join(root, "evidence"), { recursive: true });
  cpSync(join(repoRoot, "evidence", "verdicts.json"), join(root, "evidence", "verdicts.json"));
  runGit(["init", "-q", "-b", "main"], root);
  runGit(["config", "user.name", "Release Test"], root);
  runGit(["config", "user.email", "release-test@tangebricks.test"], root);
  runGit(["config", "core.autocrlf", "false"], root);
  runGit(["add", "-A"], root);
  runGit(["commit", "-q", "-m", "fixture"], root);
  return root;
}

/** `pnpm release:prepare` then `pnpm release`, with the same version options. */
function prepareAndCut(options: CutReleaseOptions & { root: string }) {
  const { root, version, bump, allowBranch, git } = options;
  prepareRelease({ root, ...(version ? { version } : {}), ...(bump ? { bump } : {}), ...(allowBranch ? { allowBranch } : {}), ...(git ? { git } : {}) });
  return cutRelease(options);
}

function bumpPatch(root: string, id: string): string {
  const manifestPath = join(root, "bricks", id, "brick.manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string };
  const [a, b, c] = manifest.version.split(".").map(Number) as [number, number, number];
  const next = `${a}.${b}.${c + 1}`;
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: next }, null, 2) + "\n");
  writeFileSync(join(root, "packages", "assembler", "catalog.generated.ts"), renderCatalogSource(buildCatalog(root)));
  runGit(["commit", "-q", "-am", `${id} ${next}`], root);
  return next;
}

describe("release versions", () => {
  test("only v0.x.y is a release", () => {
    expect(parseReleaseVersion("0.4.0")).toBe("v0.4.0");
    expect(parseReleaseVersion("v0.10.2")).toBe("v0.10.2");
    for (const bad of ["1.0.0", "v0.4", "v0.04.0", "latest", "v0.4.0-rc1"]) expect(() => parseReleaseVersion(bad)).toThrow(ReleaseRefusal);
  });

  test("the next release follows the newest tag (numerically, not as text)", () => {
    expect(nextReleaseVersion([])).toBe("v0.1.0");
    expect(nextReleaseVersion(["v0.1.0", "v0.10.0", "v0.9.3"])).toBe("v0.11.0");
    expect(nextReleaseVersion(["v0.3.0", "v0.3.2"], "patch")).toBe("v0.3.3");
    expect(nextReleaseVersion(["not-a-release", "v1.0.0"])).toBe("v0.1.0");
  });
});

describe("the catalog snapshot", () => {
  test("is deterministic: the same tree gives the same text; line endings do not change a hash", () => {
    const root = fixtureRepo();
    const a = renderReleaseSnapshot(buildReleaseSnapshot(root, "v0.1.0"));
    expect(renderReleaseSnapshot(buildReleaseSnapshot(root, "v0.1.0"))).toBe(a);
    const snapshot = JSON.parse(a) as ReturnType<typeof buildReleaseSnapshot>;
    expect(snapshot.bricks.map((b) => b.id)).toEqual(BRICKS);
    expect(snapshot.catalogVersion).toBe(buildCatalog(root).catalogVersion);
    for (const b of snapshot.bricks) expect(b.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    // CRLF in the working tree (a Windows checkout) hashes as LF
    const changelog = join(root, "bricks", BRICKS[0]!, "CHANGELOG.md");
    const before = brickSourceHash(root, BRICKS[0]!);
    writeFileSync(changelog, readFileSync(changelog, "utf8").replace(/\r?\n/g, "\r\n"));
    expect(brickSourceHash(root, BRICKS[0]!)).toBe(before);
    // any change of content does
    writeFileSync(changelog, readFileSync(changelog, "utf8") + "x");
    expect(brickSourceHash(root, BRICKS[0]!)).not.toBe(before);
  });

  test("a patch release of one brick shows as exactly that brick moving", () => {
    const root = fixtureRepo();
    const a = buildReleaseSnapshot(root, "v0.1.0");
    const next = bumpPatch(root, BRICKS[0]!);
    const b = buildReleaseSnapshot(root, "v0.1.1");
    expect(diffReleaseSnapshots(a, b)).toEqual([{ id: BRICKS[0], from: a.bricks[0]!.version, to: next, sourceChanged: true }]);
    expect(b.catalogVersion).not.toBe(a.catalogVersion);
  });
});

describe("cutRelease (in a throwaway repository)", () => {
  test("writes the snapshot, commits it signed off, and tags locally; there is no remote and nothing is pushed", () => {
    const root = fixtureRepo();
    const res = prepareAndCut({ root });
    expect(res).toMatchObject({ release: "v0.1.0", committed: true, tagged: true });
    expect(readReleaseSnapshot(join(root, "releases", "v0.1.0.json"))).toEqual(res.snapshot);
    expect(releaseTags(root)).toEqual(["v0.1.0"]);
    expect(runGit(["cat-file", "-t", "v0.1.0"], root).trim()).toBe("tag");
    const message = runGit(["log", "-1", "--format=%B"], root);
    expect(message).toMatch(/^Release v0\.1\.0/);
    expect(message).toMatch(/Signed-off-by: Release Test <release-test@tangebricks\.test>/);
    // the tagged commit holds the snapshot and the prepared files, and the tree is clean after it
    expect(runGit(["show", "--name-only", "--format=", "v0.1.0^{commit}"], root).split(/\r?\n/).filter(Boolean).sort()).toEqual([
      "CHANGELOG.md",
      "releases/v0.1.0.evidence.json",
      "releases/v0.1.0.json",
    ]);
    expect(runGit(["show", "v0.1.0:releases/v0.1.0.json"], root).replace(/\r\n/g, "\n")).toBe(renderReleaseSnapshot(res.snapshot));
    expect(runGit(["status", "--porcelain"], root).trim()).toBe("");
    expect(runGit(["remote"], root).trim()).toBe("");

    bumpPatch(root, BRICKS[1]!);
    const patch = prepareAndCut({ root, bump: "patch" });
    expect(patch.release).toBe("v0.1.1");
    expect(diffReleaseSnapshots(res.snapshot, patch.snapshot).map((d) => d.id)).toEqual([BRICKS[1]]);
  });

  test("refuses a dirty tree, an existing or older tag, an out-of-date catalog, and a non-release version", () => {
    const root = fixtureRepo();
    prepareAndCut({ root, version: "0.2.0" });
    expect(() => cutRelease({ root, version: "0.2.0" })).toThrow(/already exists/);
    expect(() => cutRelease({ root, version: "0.1.9" })).toThrow(/not newer/);
    expect(() => cutRelease({ root, version: "1.0.0" })).toThrow(/v0\.x\.y/);
    writeFileSync(join(root, "stray.txt"), "x");
    expect(() => cutRelease({ root })).toThrow(/uncommitted changes/);
    rmSync(join(root, "stray.txt"));
    // a manifest change committed without rebuilding the catalog
    const manifestPath = join(root, "bricks", BRICKS[0]!, "brick.manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string };
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: "9.9.9" }, null, 2) + "\n");
    runGit(["commit", "-q", "-am", "unbuilt"], root);
    expect(() => prepareRelease({ root })).toThrow(/catalog:build/);
    expect(() => cutRelease({ root })).toThrow(/catalog:build/);
    expect(releaseTags(root)).toEqual(["v0.2.0"]);
  });

  test("releases are cut from main; another branch is refused unless allowBranch (--allow-branch)", () => {
    const root = fixtureRepo();
    runGit(["checkout", "-q", "-b", "story/x"], root);
    expect(() => cutRelease({ root })).toThrow(/cut from main.*--allow-branch/);
    expect(releaseTags(root)).toEqual([]);
    expect(() => prepareRelease({ root })).toThrow(/cut from main.*--allow-branch/);
    expect(prepareAndCut({ root, allowBranch: true })).toMatchObject({ release: "v0.1.0", tagged: true });
  });

  test("a failed commit leaves no half-cut release: the snapshot is removed and the index is clean", () => {
    const root = fixtureRepo();
    const failingCommit: GitRunner = (args, cwd) => {
      if (args[0] === "commit") throw new Error("commit refused by a hook");
      return runGit(args, cwd);
    };
    prepareRelease({ root });
    expect(() => cutRelease({ root, git: failingCommit })).toThrow(/release commit failed.*snapshot was removed/);
    expect(existsSync(join(root, "releases", "v0.1.0.json"))).toBe(false);
    // nothing staged; the prepared files stay, uncommitted, for another try
    expect(runGit(["diff", "--cached", "--name-only"], root).trim()).toBe("");
    expect(runGit(["status", "--porcelain", "--untracked-files=all"], root).split(/\r?\n/).filter(Boolean).sort()).toEqual([
      " M CHANGELOG.md",
      "?? releases/v0.1.0.evidence.json",
    ]);
    expect(releaseTags(root)).toEqual([]);
  });

  test("a failed tag says how to finish the release or undo its commit", () => {
    const root = fixtureRepo();
    const failingTag: GitRunner = (args, cwd) => {
      if (args[0] === "tag" && args[1] === "-a") throw new Error("tag refused");
      return runGit(args, cwd);
    };
    let message = "";
    prepareRelease({ root });
    try {
      cutRelease({ root, git: failingTag });
    } catch (error) {
      message = (error as Error).message;
    }
    const commit = runGit(["rev-parse", "HEAD"], root).trim();
    expect(message).toContain(`the release commit ${commit} was made, but tagging it failed`);
    expect(message).toContain(`git tag -a v0.1.0 -m "Release v0.1.0" ${commit}`);
    expect(message).toContain("git reset --soft HEAD~1 && git restore --staged releases/v0.1.0.json CHANGELOG.md releases/v0.1.0.evidence.json");
    expect(releaseTags(root)).toEqual([]);
  });

  test("a dry run writes, commits and tags nothing", () => {
    const root = fixtureRepo();
    prepareRelease({ root });
    const head = runGit(["rev-parse", "HEAD"], root);
    const res = cutRelease({ root, dryRun: true });
    expect(res).toMatchObject({ release: "v0.1.0", committed: false, tagged: false });
    expect(existsSync(join(root, "releases", "v0.1.0.json"))).toBe(false);
    expect(runGit(["rev-parse", "HEAD"], root)).toBe(head);
    expect(releaseTags(root)).toEqual([]);
  });

  test("the release scripts have no way to push or publish", () => {
    for (const file of ["scripts/release.ts", "scripts/release-prepare.ts", "scripts/lib/release-notes.ts"]) {
      const source = readFileSync(join(repoRoot, file), "utf8");
      expect(source).not.toMatch(/["'`]push["'`]|npm publish|pnpm publish|["'`]publish["'`]/);
    }
    // Story 4.2: the publish dry run's only publish is registry:check's, which refuses any registry but 127.0.0.1.
    const release = readFileSync(join(repoRoot, "scripts", "release.ts"), "utf8");
    expect(release).toContain('await import("./registry-check.ts")');
    const check = readFileSync(join(repoRoot, "scripts", "registry-check.ts"), "utf8");
    expect(check).toMatch(/assertLocalRegistry\(url\)/);
    expect(check).toMatch(/run\("npm", \["publish", "--ignore-scripts", "--registry", registry\.url/);
  });
});

describe("story 4.2: --publish-dry-run", () => {
  const fakePublish = (seen: string[]) => async (work: string) => {
    seen.push(work);
    expect(existsSync(work)).toBe(true);
    return { registry: "http://127.0.0.1:4873/", packages: [{ name: "@tangebricks/sdk", version: "0.0.0" }] };
  };

  test("RELEASE_DRY_RUN: an unprepared version is a warning, not a refusal, and nothing is written, committed or tagged", () => {
    const root = fixtureRepo();
    const head = runGit(["rev-parse", "HEAD"], root);
    expect(() => cutRelease({ root, version: "0.5.0", dryRun: true })).toThrow(/not prepared/);
    const res = cutRelease({ root, version: "0.5.0", publishDryRun: true, allowBranch: true });
    expect(res).toMatchObject({ release: "v0.5.0", committed: false, tagged: false });
    expect(res.warnings.join("\n")).toMatch(/v0\.5\.0 is not prepared[\s\S]*the real release refuses this/);
    expect(existsSync(join(root, "releases", "v0.5.0.json"))).toBe(false);
    expect(runGit(["rev-parse", "HEAD"], root)).toBe(head);
    expect(runGit(["status", "--porcelain", "--untracked-files=all"], root).trim()).toBe("");
    expect(releaseTags(root)).toEqual([]);
  });

  test("the publish runs in a temp folder outside the repository, removed afterwards; the tree, HEAD and tags stay", async () => {
    const root = fixtureRepo();
    const seen: string[] = [];
    const result = await publishDryRun(root, fakePublish(seen));
    expect(result.packages).toEqual([{ name: "@tangebricks/sdk", version: "0.0.0" }]);
    expect(seen).toHaveLength(1);
    expect(resolve(seen[0]!).startsWith(resolve(root))).toBe(false);
    expect(existsSync(seen[0]!)).toBe(false);
    expect(runGit(["status", "--porcelain", "--untracked-files=all"], root).trim()).toBe("");
  });

  test("a publish that changes the working tree, or fails, fails the dry run", async () => {
    const root = fixtureRepo();
    await expect(
      publishDryRun(root, async () => {
        writeFileSync(join(root, "stray.txt"), "x");
        return { registry: "http://127.0.0.1:4873/", packages: [] };
      }),
    ).rejects.toThrow(/changed the working tree/);
    await expect(
      publishDryRun(root, async () => {
        throw new Error("the packed tarballs:\n  @tangebricks/sdk: test/a.test.ts must not be in the tarball (a test folder)");
      }),
    ).rejects.toThrow(/must not be in the tarball/);
  });
});

describe("story 4.5: release candidates and the release-version stamp", () => {
  /** The fixture with two release-version packages (sdk and telemetry, publish roots) at `version`, committed. */
  function withReleasePackages(root: string, version = "0.0.0"): void {
    for (const name of ["sdk", "telemetry"]) {
      mkdirSync(join(root, "packages", name), { recursive: true });
      writeFileSync(
        join(root, "packages", name, "package.json"),
        `${JSON.stringify({ name: `@tangebricks/${name}`, version, private: true, type: "module" }, null, 2)}\n`,
      );
    }
    runGit(["add", "-A"], root);
    runGit(["commit", "-q", "-m", "release-version packages"], root);
  }
  const versionOf = (root: string, name: string) =>
    (JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8")) as { version: string }).version;

  test("v0.x.y-rc.N is a release, ordered before v0.x.y; the release after a candidate is its release", () => {
    expect(parseReleaseVersion("0.6.0-rc.1")).toBe("v0.6.0-rc.1");
    expect(parseReleaseVersion("v0.6.0-rc.12")).toBe("v0.6.0-rc.12");
    for (const bad of ["v0.6.0-rc.01", "v0.6.0-beta.1", "v0.6.0-rc", "v0.6.0-rc.1.2"]) expect(() => parseReleaseVersion(bad)).toThrow(ReleaseRefusal);
    expect(nextReleaseVersion(["v0.5.0", "v0.6.0-rc.2", "v0.6.0-rc.10"])).toBe("v0.6.0");
    expect(nextReleaseVersion(["v0.5.0", "v0.6.0-rc.2", "v0.6.0"])).toBe("v0.7.0");
    const root = fixtureRepo();
    for (const t of ["v0.6.0", "v0.6.0-rc.10", "v0.5.0", "v0.6.0-rc.2"]) runGit(["tag", t], root);
    expect(releaseTags(root)).toEqual(["v0.5.0", "v0.6.0-rc.2", "v0.6.0-rc.10", "v0.6.0"]);
    // a candidate of a release that is already out is not newer than it
    expect(() => cutRelease({ root, version: "0.6.0-rc.11", dryRun: true })).toThrow(/not newer than the newest release v0\.6\.0/);
  });

  test("the release refuses while a release-version package is not at the release's version; the publish dry run only warns", () => {
    const root = fixtureRepo();
    withReleasePackages(root);
    expect(() => cutRelease({ root, version: "0.6.0-rc.1" })).toThrow(
      /not at 0\.6\.0-rc\.1; run pnpm release:prepare -- 0\.6\.0-rc\.1 first[\s\S]*@tangebricks\/sdk \(packages\/sdk\) is at 0\.0\.0/,
    );
    expect(() => cutRelease({ root, version: "0.6.0-rc.1", dryRun: true })).toThrow(/release-version packages are not at 0\.6\.0-rc\.1/);
    // --publish-dry-run on an unprepared version: a warning, as before story 4.5, naming the unstamped packages
    const rehearsal = cutRelease({ root, version: "0.6.0-rc.1", publishDryRun: true });
    expect(rehearsal).toMatchObject({ release: "v0.6.0-rc.1", committed: false, tagged: false });
    expect(rehearsal.warnings.join("\n")).toMatch(
      /@tangebricks\/sdk \(packages\/sdk\) is at 0\.0\.0, not the release version 0\.6\.0-rc\.1[\s\S]*the real release refuses this/,
    );
    expect(runGit(["status", "--porcelain", "--untracked-files=all"], root).trim()).toBe("");
  });

  test("release:prepare stamps 0.0.0 with the candidate's version, release commits it; the next prepare stamps from the candidate", () => {
    const root = fixtureRepo();
    withReleasePackages(root);
    const prepared = prepareRelease({ root, version: "0.6.0-rc.1" });
    expect(prepared.stamped.map((s) => [s.name, s.from, s.to])).toEqual([
      ["@tangebricks/sdk", "0.0.0", "0.6.0-rc.1"],
      ["@tangebricks/telemetry", "0.0.0", "0.6.0-rc.1"],
    ]);
    expect(prepared.written).toEqual(expect.arrayContaining(["packages/sdk/package.json", "packages/telemetry/package.json"]));
    expect(versionOf(root, "sdk")).toBe("0.6.0-rc.1");
    // only the version line changed
    expect(readFileSync(join(root, "packages", "sdk", "package.json"), "utf8")).toBe(
      `${JSON.stringify({ name: "@tangebricks/sdk", version: "0.6.0-rc.1", private: true, type: "module" }, null, 2)}\n`,
    );
    // the publish dry run is no longer refused for the version
    expect(cutRelease({ root, version: "0.6.0-rc.1", publishDryRun: true })).toMatchObject({ release: "v0.6.0-rc.1", committed: false });
    const cut = cutRelease({ root, version: "0.6.0-rc.1" });
    expect(cut).toMatchObject({ committed: true, tagged: true });
    expect(runGit(["show", "--name-only", "--format=", "v0.6.0-rc.1^{commit}"], root)).toMatch(
      /packages\/sdk\/package\.json[\s\S]*packages\/telemetry\/package\.json/,
    );
    expect(runGit(["status", "--porcelain", "--untracked-files=all"], root).trim()).toBe("");

    const final = prepareRelease({ root, dryRun: true });
    expect(final.release).toBe("v0.6.0");
    expect(final.stamped.map((s) => [s.from, s.to])).toEqual([
      ["0.6.0-rc.1", "0.6.0"],
      ["0.6.0-rc.1", "0.6.0"],
    ]);
    // a dry run writes nothing
    expect(versionOf(root, "sdk")).toBe("0.6.0-rc.1");
  });

  test("release:prepare refuses a release-version package at a version that is neither 0.0.0 nor the previous release", () => {
    const root = fixtureRepo();
    withReleasePackages(root, "1.2.3");
    expect(() => prepareRelease({ root, version: "0.6.0-rc.1" })).toThrow(/@tangebricks\/sdk \(packages\/sdk\) is at 1\.2\.3: neither 0\.0\.0/);
    expect(versionOf(root, "sdk")).toBe("1.2.3");
    expect(existsSync(join(root, "releases", "v0.6.0-rc.1.evidence.json"))).toBe(false);
  });
});
