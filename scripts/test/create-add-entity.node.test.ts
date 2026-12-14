// Story 4.18: create:check's add-entity step (scripts/lib/create-add-entity.ts) on an ejected registry-mode app, with the
// command's own code standing in for `npm run add-entity`: it passes when the table is added and the second run changes
// nothing, and it fails when the command does not refuse the second run.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { ADD_ENTITY_SCRIPT, planEject } from "../../packages/cli/src/index.ts";
import { main } from "../../packages/cli/src/add-entity.ts";
import type { AddEntityConfig } from "../../packages/cli/src/add-entity.ts";
import { ADDED_TABLE, addEntityProblems } from "../lib/create-add-entity.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const blueprint = JSON.parse(readFileSync(join(repoRoot, "presets", "b2b-workspace-app.blueprint.json"), "utf8")) as Record<string, unknown>;
const ejected = planEject({ blueprint, catalog, repoRoot, date: "2026-12-15", mode: "registry" });
if (!ejected.ok) throw new Error(ejected.errors.join("\n"));
const config = JSON.parse(/const config = (.*);\n/.exec(ejected.files[ADD_ENTITY_SCRIPT]!)![1]!) as AddEntityConfig;

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
function app(): string {
  const dir = mkdtempSync(join(tmpdir(), "px-create-add-entity-"));
  made.push(dir);
  for (const [path, text] of Object.entries(ejected.ok ? ejected.files : {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const runner = (dir: string) => (args: string[]) => {
  const lines: string[] = [];
  const status = main(args, config, dir, (l) => lines.push(l));
  return { status, output: lines.join("\n") };
};

describe("create:check's add-entity step (story 4.18)", () => {
  test("passes when the table is added and a second run is refused without a change", () => {
    const dir = app();
    expect(addEntityProblems(dir, runner(dir))).toEqual([]);
    expect(readFileSync(join(dir, "src", "entities.json"), "utf8")).toContain(`"name": "${ADDED_TABLE}"`);
  });

  test("fails when the second run is not refused", () => {
    const dir = app();
    const run = runner(dir);
    let calls = 0;
    const problems = addEntityProblems(dir, (args) => (calls++ === 0 ? run(args) : { status: 0, output: "" }));
    expect(problems).toEqual(expect.arrayContaining([expect.stringContaining("exited 0"), expect.stringContaining("did not say the table exists")]));
  });
});
