// Story 4.5: `pnpm release:publish` (scripts/npm-publish.ts and scripts/lib/npm-publish.ts), offline. The publish runs
// against a fake registry (packuments and gzipped tarballs in memory) and a fake `npm publish` that puts the staged files
// into it, with a provenance attestation when `--provenance` is passed. Every row of the story's I/O matrix about the
// publish is here; the trust helper's row is in npm-trust.node.test.ts and the pre-release tag rows in release.node.test.ts
// too. What this does not prove: that real npm and the real registry behave like the fakes; the owner's first tag push
// settles that, and `pnpm release:publish -- --tag <tag>` (a local Verdaccio) runs the same code against real npm.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import {
  NPM_REGISTRY,
  PublishRefusal,
  assertPublishRegistry,
  atLeast,
  distTagFor,
  fileDifferences,
  publishArgs,
  publishPackages,
  rangeNamesPrerelease,
  rangeOnlyProblems,
  readFolderFiles,
  releaseVersionPackages,
  releaseVersionProblems,
  setManifestVersion,
  stuckUnderNext,
} from "../lib/npm-publish.ts";
import type { LocalPackage, NpmPublisher, PublishOptions } from "../lib/npm-publish.ts";
import { publishList } from "../lib/publish-list.ts";
import { readTarball } from "../lib/registry-tracer.ts";
import { main as publishMain, publishUserConfig } from "../npm-publish.ts";

const repoRoot = join(import.meta.dirname, "..", "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A gzipped tar of `files` under package/, as npm makes them (only what readTarball reads is filled in). */
function tarball(files: ReadonlyMap<string, Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, body] of files) {
    const header = Buffer.alloc(512);
    header.write(`package/${path}`, 0, 100, "utf8");
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("0", 156, 1, "ascii");
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function pkg(name: string, version: string, extra: Record<string, string> = {}, manifest: Record<string, unknown> = {}): LocalPackage {
  const files = new Map<string, Buffer>([
    ["package.json", Buffer.from(`${JSON.stringify({ name, version, private: false, ...manifest }, null, 2)}\n`)],
    ["dist/index.js", Buffer.from(`export const name = ${JSON.stringify(name)};\n`)],
    ...Object.entries(extra).map(([p, t]) => [p, Buffer.from(t)] as [string, Buffer]),
  ]);
  return { name, version, stage: `/stage/${name}`, files };
}

interface FakeRegistry {
  fetch: PublishOptions["fetch"];
  npm: NpmPublisher;
  /** Every npm publish run, in order: the package and its flags. */
  publishes: Array<{ name: string; version: string; args: string[] }>;
  /** Puts a version on the registry directly (an earlier run's publish). */
  /** `tag` is the dist-tag it went out under (default latest); as on npm, a package's first version is also latest. */
  put(p: LocalPackage, options?: { attestation?: boolean; tag?: string }): void;
  /** The package names npm should fail to publish. */
  failing: Set<string>;
  /** The dist-tags of each package. */
  tags: Map<string, Record<string, string>>;
}

function fakeRegistry(registry = NPM_REGISTRY): FakeRegistry {
  const versions = new Map<string, Record<string, unknown>>();
  const tarballs = new Map<string, Buffer>();
  const tags = new Map<string, Record<string, string>>();
  const failing = new Set<string>();
  const publishes: FakeRegistry["publishes"] = [];
  const put = (p: LocalPackage, options: { attestation?: boolean; tag?: string } = {}) => {
    const url = `${registry}${p.name}/-/${p.name.split("/")[1]}-${p.version}.tgz`;
    tarballs.set(url, tarball(p.files));
    const dist: Record<string, unknown> = { tarball: url };
    if (options.attestation)
      dist.attestations = { url: `${registry}-/npm/v1/attestations/${p.name}@${p.version}`, provenance: { predicateType: "https://slsa.dev/provenance/v1" } };
    versions.set(p.name, { ...versions.get(p.name), [p.version]: { name: p.name, version: p.version, dist } });
    const before = tags.get(p.name) ?? {};
    tags.set(p.name, { ...before, ...(before.latest ? {} : { latest: p.version }), [options.tag ?? "latest"]: p.version });
  };
  const fetcher: PublishOptions["fetch"] = async (url) => {
    const tgz = tarballs.get(url);
    if (tgz) return new Response(tgz);
    const name = decodeURIComponent(url.slice(registry.length));
    const v = versions.get(name);
    if (!v) return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    return Response.json({ name, versions: v, "dist-tags": tags.get(name) ?? {} });
  };
  const npm: NpmPublisher = (p, args) => {
    publishes.push({ name: p.name, version: p.version, args });
    if (failing.has(p.name)) return { status: 1, out: "npm error 503 Service Unavailable" };
    put(p, { attestation: args.includes("--provenance"), tag: args[args.indexOf("--tag") + 1]! });
    return { status: 0, out: `+ ${p.name}@${p.version}` };
  };
  return { fetch: fetcher, npm, publishes, put, failing, tags };
}

const options = (reg: FakeRegistry, packages: LocalPackage[], provenance = true): PublishOptions => ({
  registry: NPM_REGISTRY,
  packages,
  fetch: reg.fetch,
  npmPublish: reg.npm,
  provenance,
  sleep: async () => {},
  log: () => {},
  confirmTimeoutMs: 0,
});

// A release candidate: sdk is a release-version package (0.6.0-rc.1), core-auth a brick at its own version.
const SDK = () => pkg("@tangebricks/sdk", "0.6.0-rc.1");
// A real brick names the SDK as a peer: on a release candidate it packs as ^0.6.0-rc.1.
const AUTH = () => pkg("@tangebricks/core-auth", "2.6.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.6.0-rc.1" } });
const CLI = () => pkg("@tangebricks/cli", "0.6.0-rc.1");

describe("the registry guard", () => {
  test("REAL_REGISTRY_OUTSIDE_CI: the real registry only under GITHUB_ACTIONS=true and only spelled exactly; the default is local", () => {
    expect(assertPublishRegistry(NPM_REGISTRY, { GITHUB_ACTIONS: "true" })).toBe("npm");
    expect(() => assertPublishRegistry(NPM_REGISTRY, {})).toThrow(/outside the release workflow/);
    expect(() => assertPublishRegistry(NPM_REGISTRY, { GITHUB_ACTIONS: "1" })).toThrow(PublishRefusal);
    expect(assertPublishRegistry("http://127.0.0.1:4873/", {})).toBe("local");
    for (const other of ["https://registry.npmjs.org", "https://registry.yarnpkg.com/", "http://localhost:4873/", "https://npm.pkg.github.com/"])
      expect(() => assertPublishRegistry(other, { GITHUB_ACTIONS: "true" })).toThrow(PublishRefusal);
  });

  test("REAL_REGISTRY_OUTSIDE_CI: the command refuses before packing anything", async () => {
    const code = await publishMain(["--tag", "v0.6.0-rc.1", "--registry", NPM_REGISTRY], { PATH: process.env.PATH });
    expect(code).toBe(2);
    // an existing local registry is refused too: only the real one, or the self-started Verdaccio (no --registry)
    expect(await publishMain(["--tag", "v0.6.0-rc.1", "--registry", "http://127.0.0.1:4873/"], { PATH: process.env.PATH })).toBe(2);
  });

  test("the run's npm user config names ${NODE_AUTH_TOKEN}, never a token, and none at all without one (trusted publishing)", () => {
    const withToken = publishUserConfig(NPM_REGISTRY, "npm", { NODE_AUTH_TOKEN: "npm_secret_value" });
    expect(withToken).toContain("//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}");
    expect(withToken).not.toContain("npm_secret_value");
    expect(publishUserConfig(NPM_REGISTRY, "npm", { NODE_AUTH_TOKEN: "" })).not.toContain("_authToken");
    expect(publishUserConfig(NPM_REGISTRY, "npm", {})).not.toContain("_authToken");
  });
});

describe("versions and dist-tags", () => {
  test("PRE_RELEASE_TAG: a pre-release goes under next, any other version under latest", () => {
    expect(distTagFor("0.6.0-rc.1")).toBe("next");
    expect(distTagFor("0.6.0")).toBe("latest");
    expect(distTagFor("2.6.0")).toBe("latest");
    expect(distTagFor("2.6.0", { "@tangebricks/sdk": "^0.6.0" })).toBe("latest");
    expect(publishArgs(NPM_REGISTRY, "next", true)).toEqual([
      "publish",
      "--ignore-scripts",
      "--access",
      "public",
      "--tag",
      "next",
      "--registry",
      NPM_REGISTRY,
      "--provenance",
    ]);
    expect(publishArgs("http://127.0.0.1:4873/", "latest", false)).toEqual([
      "publish",
      "--ignore-scripts",
      "--access",
      "public",
      "--tag",
      "latest",
      "--registry",
      "http://127.0.0.1:4873/",
    ]);
    expect(atLeast("11.5.1", "11.5.1")).toBe(true);
    expect(atLeast("11.10.0", "11.5.1")).toBe(true);
    expect(atLeast("10.9.2", "11.5.1")).toBe(false);
  });

  test("PRE_RELEASE_PEER: a brick whose packed @tangebricks peers name a pre-release goes under next", () => {
    expect(distTagFor("2.6.0", { "@tangebricks/sdk": "^0.7.0-rc.1" })).toBe("next");
    expect(distTagFor("1.0.0", { "@tangebricks/sdk": "^0.6.0", "@tangebricks/multi-workspace": "^2.0.0-beta.0" })).toBe("next");
    // only first-party peers decide
    expect(distTagFor("1.0.0", { react: "^19.0.0-rc.1" })).toBe("latest");
    expect(rangeNamesPrerelease("^0.7.0-rc.1")).toBe(true);
    expect(rangeNamesPrerelease(">=1.0.0 <2.0.0-0")).toBe(true);
    expect(rangeNamesPrerelease("^0.7.0")).toBe(false);
    expect(rangeNamesPrerelease("*")).toBe(false);
  });

  test("TAG_VERSION_MISMATCH: the release-version packages are the publish list's packages/ ones, and a tag they do not carry fails", async () => {
    const listed = releaseVersionPackages(repoRoot);
    expect(listed.map((p) => p.name).sort()).toEqual(
      [
        "@tangebricks/assembler",
        "@tangebricks/blueprint",
        "@tangebricks/cli",
        "@tangebricks/core-nodes",
        "@tangebricks/create",
        "@tangebricks/gateway-adapters",
        "@tangebricks/mcp-server",
        "@tangebricks/runtime",
        "@tangebricks/sdk",
        "@tangebricks/telemetry",
      ].sort(),
    );
    expect(publishList(repoRoot)).toHaveLength(44);
    expect(releaseVersionProblems([{ name: "@tangebricks/sdk", dir: "packages/sdk", version: "0.0.0" }], "0.6.0")).toEqual([
      "@tangebricks/sdk (packages/sdk) is at 0.0.0, not the release version 0.6.0",
    ]);
    expect(releaseVersionProblems([{ name: "@tangebricks/sdk", dir: "packages/sdk", version: "0.6.0" }], "0.6.0")).toEqual([]);
    // In this repository the packages are not stamped with an unreleased version, so the command refuses before packing.
    const version = listed[0]!.version === "0.6.0" ? "0.6.1" : "0.6.0";
    expect(await publishMain(["--tag", `v${version}`], { PATH: process.env.PATH })).toBe(2);
    // and a tag that is not a release, or not spelled as one
    expect(await publishMain(["--tag", "0.6.0"], { PATH: process.env.PATH })).toBe(2);
    expect(await publishMain(["--tag", "v1.0.0"], { PATH: process.env.PATH })).toBe(2);
    expect(await publishMain([], { PATH: process.env.PATH })).toBe(2);
  });

  test("the stamp changes only the top-level version line", () => {
    const text = `{\n  "name": "@tangebricks/sdk",\n  "version": "0.0.0",\n  "dependencies": {\n    "x": "1.0.0"\n  },\n  "peer": { "version": "9.9.9" }\n}\n`;
    expect(setManifestVersion(text, "0.6.0-rc.1")).toBe(text.replace('"version": "0.0.0"', '"version": "0.6.0-rc.1"'));
    expect(() => setManifestVersion(`{ "name": "x" }`, "1.0.0")).toThrow(/no version/);
  });
});

describe("the published-and-identical check", () => {
  test("files compare byte for byte; package.json as JSON, key order aside", () => {
    const a = SDK().files;
    expect(fileDifferences(a, new Map(a))).toEqual([]);
    const reordered = new Map(a);
    reordered.set("package.json", Buffer.from(JSON.stringify({ private: false, version: "0.6.0-rc.1", name: "@tangebricks/sdk" })));
    expect(fileDifferences(a, reordered)).toEqual([]);
    const changed = new Map(a);
    changed.set("dist/index.js", Buffer.from("export const name = 'other';\n"));
    changed.set("dist/extra.js", Buffer.from(""));
    changed.delete("package.json");
    expect(fileDifferences(a, changed)).toEqual([
      "dist/extra.js (only in the published package)",
      "dist/index.js",
      "package.json (not in the published package)",
    ]);
  });

  test("a staged folder reads back as its files, forward slashes", () => {
    const dir = mkdtempSync(join(tmpdir(), "px-npm-publish-"));
    dirs.push(dir);
    const p = SDK();
    for (const [path, body] of p.files) {
      const full = join(dir, ...path.split("/"));
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body);
    }
    expect(fileDifferences(readFolderFiles(dir), p.files)).toEqual([]);
  });
});

describe("publishPackages (a fake registry and a fake npm)", () => {
  test("FIRST_PUBLISH: everything absent is published in order with provenance, each confirmed with its attestation", async () => {
    const reg = fakeRegistry();
    const out = await publishPackages(options(reg, [SDK(), AUTH(), CLI()]));
    expect(out).toEqual([
      { name: "@tangebricks/sdk", version: "0.6.0-rc.1", distTag: "next", action: "published" },
      { name: "@tangebricks/core-auth", version: "2.6.0", distTag: "next", action: "published" },
      { name: "@tangebricks/cli", version: "0.6.0-rc.1", distTag: "next", action: "published" },
    ]);
    expect(reg.publishes.map((p) => p.name)).toEqual(["@tangebricks/sdk", "@tangebricks/core-auth", "@tangebricks/cli"]);
    expect(reg.publishes[1]!.args).toEqual(expect.arrayContaining(["--tag", "next"]));
    for (const p of reg.publishes) expect(p.args).toEqual(expect.arrayContaining(["--provenance", "--access", "public", "--registry", NPM_REGISTRY]));
    // PRE_RELEASE_TAG: the release-version packages under next; the brick, whose sdk peer is ^0.6.0-rc.1, under next at
    // its own version. A first publish also gets latest, as npm does.
    expect(reg.tags.get("@tangebricks/sdk")).toEqual({ next: "0.6.0-rc.1", latest: "0.6.0-rc.1" });
    expect(reg.tags.get("@tangebricks/core-auth")).toEqual({ next: "2.6.0", latest: "2.6.0" });
  });

  test("FIRST_PUBLISH: the first failure stops the run, and a re-run resumes after what was published", async () => {
    const reg = fakeRegistry();
    reg.failing.add("@tangebricks/core-auth");
    await expect(publishPackages(options(reg, [SDK(), AUTH(), CLI()]))).rejects.toThrow(
      /npm publish of @tangebricks\/core-auth@2\.6\.0 exited 1; nothing after it/,
    );
    expect(reg.publishes.map((p) => p.name)).toEqual(["@tangebricks/sdk", "@tangebricks/core-auth"]);
    reg.failing.clear();
    const again = await publishPackages(options(reg, [SDK(), AUTH(), CLI()]));
    expect(again.map((o) => [o.name, o.action])).toEqual([
      ["@tangebricks/sdk", "skipped"],
      ["@tangebricks/core-auth", "published"],
      ["@tangebricks/cli", "published"],
    ]);
  });

  test("RERUN_PARTIAL: versions already on npm with identical content are skipped, the rest published", async () => {
    const reg = fakeRegistry();
    reg.put(SDK(), { attestation: true });
    // the registry's package.json may order its keys otherwise: still identical
    const auth = AUTH();
    reg.put({ ...auth, files: new Map([...auth.files].reverse()) }, { attestation: true });
    const out = await publishPackages(options(reg, [SDK(), AUTH(), CLI()]));
    expect(out.map((o) => [o.name, o.action])).toEqual([
      ["@tangebricks/sdk", "skipped"],
      ["@tangebricks/core-auth", "skipped"],
      ["@tangebricks/cli", "published"],
    ]);
    expect(reg.publishes.map((p) => p.name)).toEqual(["@tangebricks/cli"]);
  });

  test("BRICK_NOT_BUMPED: a same-version brick with other content fails naming it, and nothing at all is published", async () => {
    const reg = fakeRegistry();
    reg.put({ ...AUTH(), files: new Map([...AUTH().files, ["README.md", Buffer.from("the published readme\n")]]) }, { attestation: true });
    await expect(publishPackages(options(reg, [SDK(), AUTH(), CLI()]))).rejects.toThrow(
      /nothing was published:\n {2}@tangebricks\/core-auth@2\.6\.0 is already on the registry with other content \(same version, other source: README\.md \(only in the published package\)\): bump its version/,
    );
    expect(reg.publishes).toEqual([]);
  });

  test("a published version with no provenance attestation is not confirmed (the real registry); a local one needs none", async () => {
    const reg = fakeRegistry();
    const npmWithoutAttestation: NpmPublisher = (p, args) =>
      reg.npm(
        p,
        args.filter((a) => a !== "--provenance"),
      );
    await expect(publishPackages({ ...options(reg, [SDK()]), npmPublish: npmWithoutAttestation })).rejects.toThrow(
      /@tangebricks\/sdk@0\.6\.0-rc\.1 was published, but could not be confirmed: the registry lists it with no provenance attestation/,
    );
    const local = fakeRegistry();
    expect(await publishPackages(options(local, [SDK()], false))).toEqual([expect.objectContaining({ action: "published" })]);
    expect(local.publishes[0]!.args).not.toContain("--provenance");
  });

  test("a registry tarball that differs from the local pack after the publish fails the run", async () => {
    const reg = fakeRegistry();
    const tampering: NpmPublisher = (p, args) => reg.npm({ ...p, files: new Map([...p.files, ["extra.txt", Buffer.from("x")]]) }, args);
    await expect(publishPackages({ ...options(reg, [SDK(), CLI()]), npmPublish: tampering })).rejects.toThrow(
      /was published, but the registry's tarball differs from the local pack: extra\.txt/,
    );
    // the check runs once everything is uploaded, so both went out; the run still fails, naming the package
    expect(reg.publishes).toHaveLength(2);
  });

  test("RANGE_ONLY: a same-version brick whose only difference is a first-party range that accepts this run's version is skipped", async () => {
    const reg = fakeRegistry();
    const published = pkg("@tangebricks/core-auth", "2.6.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.6.0-rc.1" } });
    reg.put(published, { attestation: true });
    const sdk = pkg("@tangebricks/sdk", "0.6.0");
    const local = pkg("@tangebricks/core-auth", "2.6.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.6.0" } });
    const out = await publishPackages(options(reg, [sdk, local]));
    expect(out.map((o) => [o.name, o.action, o.distTag])).toEqual([
      ["@tangebricks/sdk", "published", "latest"],
      ["@tangebricks/core-auth", "skipped", "latest"],
    ]);
    expect(reg.publishes.map((p) => p.name)).toEqual(["@tangebricks/sdk"]);
  });

  test("RANGE_NO_LONGER_ACCEPTS: a published range that does not accept this run's version fails naming the brick, nothing published", async () => {
    const reg = fakeRegistry();
    reg.put(pkg("@tangebricks/core-auth", "2.6.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.6.0-rc.1" } }), { attestation: true });
    const sdk = pkg("@tangebricks/sdk", "0.7.0");
    const local = pkg("@tangebricks/core-auth", "2.6.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.7.0" } });
    await expect(publishPackages(options(reg, [sdk, local]))).rejects.toThrow(
      /nothing was published:\n {2}@tangebricks\/core-auth@2\.6\.0 is already on the registry with other content \(same version, other source: package\.json \(peerDependencies @tangebricks\/sdk: the published range \^0\.6\.0-rc\.1 does not accept 0\.7\.0\)\): bump its version/,
    );
    expect(reg.publishes).toEqual([]);
  });

  test("BRICK_TO_BRICK_RANGE_ONLY: a brick peer's range that accepts the local brick's version in this run is skipped", async () => {
    const reg = fakeRegistry();
    reg.put(pkg("@tangebricks/admin-console", "1.0.0", {}, { peerDependencies: { "@tangebricks/multi-workspace": "^1.2.0" } }), { attestation: true });
    const workspace = pkg("@tangebricks/multi-workspace", "1.3.0");
    const local = pkg("@tangebricks/admin-console", "1.0.0", {}, { peerDependencies: { "@tangebricks/multi-workspace": "^1.3.0" } });
    const out = await publishPackages(options(reg, [workspace, local]));
    expect(out.map((o) => [o.name, o.action])).toEqual([
      ["@tangebricks/multi-workspace", "published"],
      ["@tangebricks/admin-console", "skipped"],
    ]);
  });

  test("a range-only difference with any other file changed, or another manifest field changed, still fails", async () => {
    const reg = fakeRegistry();
    reg.put(pkg("@tangebricks/core-auth", "2.6.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.6.0-rc.1" } }), { attestation: true });
    const sdk = pkg("@tangebricks/sdk", "0.6.0");
    const withDist = pkg("@tangebricks/core-auth", "2.6.0", { "dist/extra.js": "" }, { peerDependencies: { "@tangebricks/sdk": "^0.6.0" } });
    await expect(publishPackages(options(reg, [sdk, withDist]))).rejects.toThrow(/core-auth@2\.6\.0 .*dist\/extra\.js.*package\.json.*bump its version/);
    const withField = pkg("@tangebricks/core-auth", "2.6.0", {}, { description: "new", peerDependencies: { "@tangebricks/sdk": "^0.6.0" } });
    await expect(publishPackages(options(reg, [sdk, withField]))).rejects.toThrow(/differs in more than @tangebricks ranges\)\): bump its version/);
    expect(reg.publishes).toEqual([]);
  });

  test("rangeOnlyProblems: names, sections, ranges and the run's versions", () => {
    const versions = new Map([
      ["@tangebricks/sdk", "0.6.0"],
      ["@tangebricks/credit-wallet", "2.1.0"],
    ]);
    const m = (peerDependencies: Record<string, string>, dependencies: Record<string, string> = { zod: "4.6.7" }) => ({
      name: "x",
      version: "1.0.0",
      dependencies,
      peerDependencies,
    });
    expect(rangeOnlyProblems(m({ "@tangebricks/sdk": "^0.6.0" }), m({ "@tangebricks/sdk": "^0.6.0-rc.1" }), versions)).toEqual([]);
    expect(rangeOnlyProblems(m({ "@tangebricks/sdk": "^0.6.0" }), m({ "@tangebricks/sdk": "^0.6.0" }, { zod: "4.6.8" }), versions)).toEqual([
      "package.json differs in more than @tangebricks ranges",
    ]);
    expect(
      rangeOnlyProblems(m({ "@tangebricks/sdk": "^0.6.0", "@tangebricks/credit-wallet": "^2.1.0" }), m({ "@tangebricks/sdk": "^0.6.0" }), versions),
    ).toEqual(["peerDependencies @tangebricks/credit-wallet is new"]);
    expect(rangeOnlyProblems(m({ "@tangebricks/ghost": "^1.0.0" }), m({ "@tangebricks/ghost": "^1.0.0-rc.1" }), versions)).toEqual([
      "peerDependencies @tangebricks/ghost: not published in this run, so its range cannot be checked",
    ]);
    // a range moved between sections is not range-only
    expect(rangeOnlyProblems(m({}, { "@tangebricks/sdk": "0.6.0" }), m({ "@tangebricks/sdk": "^0.6.0" }, {}), versions)).toEqual([
      "dependencies @tangebricks/sdk is new",
      "peerDependencies @tangebricks/sdk is gone",
    ]);
  });

  test("DEV_ONLY_CHANGED: devDependencies are not in the staged manifest, so a dev-only change makes no difference", async () => {
    const { stagedManifest } = await import("../lib/registry-tracer.ts");
    const packed = (dev: string) => ({ name: "@tangebricks/core-auth", version: "2.6.0", private: true, devDependencies: { "@tangebricks/runtime": dev } });
    const a = new Map([["package.json", Buffer.from(JSON.stringify(stagedManifest(packed("0.6.0-rc.1"))))]]);
    const b = new Map([["package.json", Buffer.from(JSON.stringify(stagedManifest(packed("0.6.0"))))]]);
    expect(fileDifferences(a, b)).toEqual([]);
    expect(JSON.parse(a.get("package.json")!.toString("utf8"))).not.toHaveProperty("devDependencies");
  });

  test("PRE_RELEASE_PEER: a bumped brick whose packed peer names a pre-release is published under next", async () => {
    const reg = fakeRegistry();
    const sdk = pkg("@tangebricks/sdk", "0.7.0-rc.1");
    const brick = pkg("@tangebricks/core-auth", "2.7.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.7.0-rc.1" } });
    const plain = pkg("@tangebricks/feature-flags", "1.1.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.6.0" } });
    const out = await publishPackages(options(reg, [sdk, brick, plain]));
    expect(out.map((o) => [o.name, o.distTag])).toEqual([
      ["@tangebricks/sdk", "next"],
      ["@tangebricks/core-auth", "next"],
      ["@tangebricks/feature-flags", "latest"],
    ]);
    expect(reg.publishes[1]!.args).toEqual(expect.arrayContaining(["--tag", "next"]));
  });

  test("LISTING_LAG: everything is uploaded before anything is confirmed, and confirmation waits for the registry to list it", async () => {
    // v0.6.0-rc.1: npm took about 5 minutes to list a brand-new package, longer than the old per-package wait
    const reg = fakeRegistry();
    const events: string[] = [];
    let hidden = 3; // packument lookups after the uploads that still answer 404
    const lagging: PublishOptions["fetch"] = async (url) => {
      if (!url.endsWith(".tgz") && reg.publishes.length === 3 && hidden-- > 0) return new Response("", { status: 404 });
      return reg.fetch(url);
    };
    const npm: NpmPublisher = (p, args) => {
      events.push(`upload ${p.name}`);
      return reg.npm(p, args);
    };
    const out = await publishPackages({
      ...options(reg, [SDK(), AUTH(), CLI()]),
      fetch: lagging,
      npmPublish: npm,
      log: (line) => events.push(line),
      confirmTimeoutMs: 60_000,
      confirmIntervalMs: 1,
    });
    expect(out.map((o) => o.action)).toEqual(["published", "published", "published"]);
    const firstConfirm = events.findIndex((e) => e.includes(": confirmed"));
    expect(events.findLastIndex((e) => e.startsWith("upload "))).toBeLessThan(firstConfirm);
    expect(events.filter((e) => e.includes(": confirmed"))).toHaveLength(3);
  });

  test("LISTING_LAG: at the shared deadline every unconfirmed package is named, with the re-run hint", async () => {
    const reg = fakeRegistry();
    const never: PublishOptions["fetch"] = async (url) => (reg.publishes.length === 2 ? new Response("", { status: 404 }) : reg.fetch(url));
    await expect(publishPackages({ ...options(reg, [SDK(), CLI()]), fetch: never })).rejects.toThrow(
      /@tangebricks\/sdk@0\.6\.0-rc\.1 was published, but could not be confirmed: the registry does not list it\n {2}@tangebricks\/cli@0\.6\.0-rc\.1 was published, but could not be confirmed: the registry does not list it\n {2}\(once npm lists them, a re-run skips them/,
    );
    expect(reg.publishes).toHaveLength(2);
  });

  test("the post-publish confirmation retries a tarball the registry cannot serve yet", async () => {
    const reg = fakeRegistry();
    let misses = 2;
    const lagging: PublishOptions["fetch"] = async (url) => (url.endsWith(".tgz") && misses-- > 0 ? new Response("", { status: 404 }) : reg.fetch(url));
    const out = await publishPackages({ ...options(reg, [SDK()]), fetch: lagging, confirmTimeoutMs: 60_000, confirmIntervalMs: 1 });
    expect(out).toEqual([expect.objectContaining({ action: "published" })]);
    expect(misses).toBeLessThan(0);
  });

  describe("STUCK_UNDER_NEXT: a version npm has, which this run would publish under latest", () => {
    // npm has core-auth@2.7.0, published under next during 0.7.0-rc.1; this run (0.7.0) packs the same files with peer ^0.7.0
    const rc = () => pkg("@tangebricks/core-auth", "2.7.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.7.0-rc.1" } });
    const final = () => pkg("@tangebricks/core-auth", "2.7.0", {}, { peerDependencies: { "@tangebricks/sdk": "^0.7.0" } });
    const sdk = () => pkg("@tangebricks/sdk", "0.7.0");
    const withLatest = (latest: string) => {
      const reg = fakeRegistry();
      reg.put(pkg("@tangebricks/core-auth", latest), { attestation: true });
      reg.put(rc(), { attestation: true, tag: "next" });
      if (latest === "2.7.0") reg.put(rc(), { attestation: true });
      return reg;
    };

    test("refused, naming the brick, when npm's latest is an older version; nothing is published", async () => {
      const reg = withLatest("2.6.0");
      expect(reg.tags.get("@tangebricks/core-auth")).toEqual({ latest: "2.6.0", next: "2.7.0" });
      await expect(publishPackages(options(reg, [sdk(), final()]))).rejects.toThrow(
        /nothing was published:\n {2}@tangebricks\/core-auth@2\.7\.0 is on npm but not under latest \(latest is 2\.6\.0\): bump its version/,
      );
      expect(reg.publishes).toEqual([]);
    });

    test("skipped when npm's latest is this version", async () => {
      const reg = withLatest("2.7.0");
      const out = await publishPackages(options(reg, [sdk(), final()]));
      expect(out.map((o) => [o.name, o.action])).toEqual([
        ["@tangebricks/sdk", "published"],
        ["@tangebricks/core-auth", "skipped"],
      ]);
    });

    test("skipped when npm's latest is a newer version", async () => {
      const reg = withLatest("2.8.0");
      const out = await publishPackages(options(reg, [sdk(), final()]));
      expect(out.find((o) => o.name === "@tangebricks/core-auth")!.action).toBe("skipped");
    });

    test("a re-run of the pre-release (still under next) is skipped", async () => {
      const reg = withLatest("2.6.0");
      const out = await publishPackages(options(reg, [pkg("@tangebricks/sdk", "0.7.0-rc.1"), rc()]));
      expect(out.map((o) => [o.name, o.action, o.distTag])).toEqual([
        ["@tangebricks/sdk", "published", "next"],
        ["@tangebricks/core-auth", "skipped", "next"],
      ]);
    });

    test("stuckUnderNext: only a latest run with latest missing or older", () => {
      expect(stuckUnderNext("2.7.0", "latest", undefined)).toBe("on npm but not under latest (latest is not set)");
      expect(stuckUnderNext("2.7.0", "latest", "2.6.0")).toBe("on npm but not under latest (latest is 2.6.0)");
      expect(stuckUnderNext("2.7.0", "latest", "2.7.0")).toBeUndefined();
      expect(stuckUnderNext("2.7.0", "latest", "3.0.0")).toBeUndefined();
      expect(stuckUnderNext("2.7.0", "next", "2.6.0")).toBeUndefined();
    });
  });

  test("the fake tarballs read back with the tracer's reader (the one the check uses)", () => {
    const files = SDK().files;
    expect(fileDifferences(readTarball(tarball(files)), files)).toEqual([]);
  });
});
