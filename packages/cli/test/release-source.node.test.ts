// Story 4.16: eject from a CLI installed from npm reads the release index it carries, and writes the app the repository
// would write. The CI proof with a real install from a local registry is `pnpm eject:check` (scripts/lib/eject-outside.ts).
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { planEject } from "../src/index.ts";
import { blueprintPath } from "../src/bin.ts";
import {
  RELEASE_INDEX,
  RELEASE_PRESETS,
  buildReleaseIndex,
  firstPartySource,
  isRepository,
  presetNames,
  presetsDir,
  releaseSource,
  repositorySource,
} from "../src/first-party.ts";
import type { ReleaseIndex } from "../src/first-party.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DATE = "2026-12-14";
// Round-tripped through JSON, as the published CLI reads it from dist/release/index.json.
const index = JSON.parse(JSON.stringify(buildReleaseIndex(repoRoot))) as ReleaseIndex;
// A root no generated file can contain, so the self-check's forbidden paths do not depend on the output's wording.
const release = releaseSource(index, join(tmpdir(), "px-release-root-4f9c2e"));
const repository = repositorySource(repoRoot);
const scratch = mkdtempSync(join(tmpdir(), "px-release-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const presetFiles = readdirSync(join(repoRoot, "presets")).filter((f) => f.endsWith(".blueprint.json"));
const TWO_TABLES = {
  project: "two-tables",
  identity: "core-auth",
  bricks: ["multi-workspace", "core-auth", "omnichannel-outbound", "dynamic-entities"],
  entities: [
    { name: "customers", fields: [{ name: "name", type: "text", required: true }] },
    { name: "orders", fields: [{ name: "total", type: "number" }] },
  ],
};

/** The inputs that must eject (registry mode, core-auth as the identity); any other is only compared with the repository. */
const EJECTS = new Set([
  "ai-credits-saas.blueprint.json",
  "b2b-workspace-app.blueprint.json",
  "reference-ai-saas.blueprint.json",
  "stripe-discord-ops.blueprint.json",
  "two tables",
]);

describe("the release index", () => {
  test("holds every published package at its repository version, and source facts only (no source text)", () => {
    expect(index.published).toEqual([...repository.published()].sort());
    for (const pkg of index.packages) {
      expect(pkg.json.version).toBe(repository.packages.get(pkg.name)!.json.version);
      for (const facts of Object.values(pkg.files)) if (facts) expect(Object.keys(facts).sort()).toEqual(["env", "imports"]);
    }
    expect(index.license).toBe(repository.license());
  });

  test.each([
    ...presetFiles.map((f) => [f, JSON.parse(readFileSync(join(repoRoot, "presets", f), "utf8")) as Record<string, unknown>]),
    ["two tables", TWO_TABLES],
  ] as Array<[string, Record<string, unknown>]>)("%s: registry-mode eject from the release index writes what the repository writes", (name, blueprint) => {
    const options = { blueprint: { ...blueprint, identity: blueprint.identity ?? "core-auth" }, catalog, repoRoot, date: DATE, mode: "registry" as const };
    const fromRepo = planEject({ ...options, source: repository });
    const fromRelease = planEject({ ...options, source: release });
    if (EJECTS.has(name)) expect(fromRepo.ok, fromRepo.ok ? "" : fromRepo.errors.join("\n")).toBe(true);
    expect(fromRelease.ok).toBe(fromRepo.ok);
    if (fromRepo.ok && fromRelease.ok) {
      expect(fromRelease.files).toEqual(fromRepo.files);
      expect(fromRelease.registry).toEqual(fromRepo.registry);
    }
  });

  test("the two-table blueprint ejects with both tables and registry versions of the packages", () => {
    const plan = planEject({ blueprint: TWO_TABLES, catalog, repoRoot, date: DATE, source: release });
    expect(plan.ok, plan.ok ? "" : plan.errors.join("\n")).toBe(true);
    if (!plan.ok) return;
    expect(Object.keys(plan.registry)).toContain("@tangebricks/dynamic-entities");
    expect(Object.keys(plan.files).some((p) => p.startsWith("vendor/"))).toBe(false);
    const sql = Object.entries(plan.files)
      .filter(([p]) => p.endsWith(".sql"))
      .map(([, t]) => t)
      .join("\n");
    expect(sql).toMatch(/customers/);
    expect(sql).toMatch(/orders/);
  });

  test("--vendor from the release index is refused: the published CLI carries no package sources", () => {
    const plan = planEject({ blueprint: TWO_TABLES, catalog, repoRoot, date: DATE, source: release, mode: "vendor" });
    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.errors.join("\n")).toMatch(/--vendor .*checkout of the repository/);
  });

  test("an index of another version is refused", () => {
    expect(() => releaseSource({ ...index, version: 99 })).toThrow(/version 99/);
  });
});

describe("choosing the source and the presets", () => {
  test("inside the repository: the repository and its presets/", () => {
    expect(isRepository(repoRoot)).toBe(true);
    expect((firstPartySource(repoRoot, join(scratch, "none")) as { kind: string }).kind).toBe("repository");
    expect(presetsDir(repoRoot, join(scratch, "none"))).toBe(join(repoRoot, "presets"));
  });

  test("installed from npm: the release index and the presets it carries; a missing index is a clear problem", () => {
    const installed = join(scratch, "node_modules");
    const releaseDir = join(scratch, "release");
    mkdirSync(installed, { recursive: true });
    expect(firstPartySource(installed, releaseDir)).toMatch(/no release index/);
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, RELEASE_INDEX), "{ truncated");
    expect(firstPartySource(installed, releaseDir)).toMatch(/cannot be read .*reinstall @tangebricks\/cli/);
    writeFileSync(join(releaseDir, RELEASE_INDEX), JSON.stringify({ ...index, version: 99 }));
    expect(firstPartySource(installed, releaseDir)).toMatch(/version 99/);
    mkdirSync(join(releaseDir, RELEASE_PRESETS), { recursive: true });
    writeFileSync(join(releaseDir, RELEASE_INDEX), JSON.stringify(index));
    writeFileSync(join(releaseDir, RELEASE_PRESETS, "ai-credits-saas.blueprint.json"), "{}");
    expect((firstPartySource(installed, releaseDir) as { kind: string }).kind).toBe("release");
    expect(presetsDir(installed, releaseDir)).toBe(join(releaseDir, RELEASE_PRESETS));
    expect(presetNames(join(releaseDir, RELEASE_PRESETS))).toEqual(["ai-credits-saas"]);
    expect(blueprintPath("ai-credits-saas", installed, scratch, join(releaseDir, RELEASE_PRESETS))).toBe(
      join(releaseDir, RELEASE_PRESETS, "ai-credits-saas.blueprint.json"),
    );
    expect(blueprintPath("nope", installed, scratch, join(releaseDir, RELEASE_PRESETS))).toBeUndefined();
  });
});
