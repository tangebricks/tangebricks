// Story 4.31: the fixture releases and file checks of `pnpm upgrade:check`, offline.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { parseChangelog } from "@tangebricks/assembler";
import { appHashes, changedFiles, makeFixtureRelease, patchChangeProblems } from "../lib/upgrade-check.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function stage(): string {
  const dir = mkdtempSync(join(tmpdir(), "px-upgrade-check-"));
  made.push(dir);
  mkdirSync(join(dir, "migrations"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@tangebricks/x", version: "1.2.3", private: false }));
  writeFileSync(join(dir, "brick.manifest.json"), JSON.stringify({ kind: "brick", id: "x", version: "1.2.3", migrations: ["migrations/0001_x.sql"] }));
  writeFileSync(join(dir, "migrations", "0001_x.sql"), "CREATE TABLE x (id TEXT);\n");
  writeFileSync(join(dir, "CHANGELOG.md"), "# Changelog\n\n## 1.2.3 — before\n\n- Old.\n");
  return dir;
}

describe("upgrade:check fixtures", () => {
  test("a fixture patch has the version, a CHANGELOG section on top and the migration last in the manifest", () => {
    const from = stage();
    const out = join(from, "..", `${from.split(/[\\/]/).pop()}-out`);
    made.push(out);
    makeFixtureRelease(from, out, { version: "1.2.4", notes: "a fixture", migration: { file: "0002_y.sql", sql: "CREATE TABLE y (id TEXT);\n" } });
    expect(JSON.parse(readFileSync(join(out, "package.json"), "utf8")).version).toBe("1.2.4");
    const manifest = JSON.parse(readFileSync(join(out, "brick.manifest.json"), "utf8")) as { version: string; migrations: string[] };
    expect(manifest.version).toBe("1.2.4");
    expect(manifest.migrations).toEqual(["migrations/0001_x.sql", "migrations/0002_y.sql"]);
    expect(readFileSync(join(out, "migrations", "0002_y.sql"), "utf8")).toBe("CREATE TABLE y (id TEXT);\n");
    expect(Object.keys(parseChangelog(readFileSync(join(out, "CHANGELOG.md"), "utf8")))).toEqual(["1.2.4", "1.2.3"]);
    // The staged package itself is untouched.
    expect(JSON.parse(readFileSync(join(from, "package.json"), "utf8")).version).toBe("1.2.3");
  });

  test("a fixture migration needs a brick", () => {
    const from = stage();
    rmSync(join(from, "brick.manifest.json"));
    expect(() => makeFixtureRelease(from, `${from}-out`, { version: "1.2.4", notes: "n", migration: { file: "a.sql", sql: "" } })).toThrow(/not a brick/);
    made.push(`${from}-out`);
  });

  test("the changed files of an applied patch", () => {
    const dir = stage();
    const before = appHashes(dir);
    writeFileSync(join(dir, "CHANGELOG.md"), "changed");
    expect(changedFiles(before, appHashes(dir))).toEqual(["CHANGELOG.md"]);
    const good = ["migrations/0032_audit-trail__9001_upgrade_check.sql", "package-lock.json", "package.json", "project.json", "src/index.ts"];
    expect(patchChangeProblems(good, "audit-trail", "9001_upgrade_check.sql")).toEqual([]);
    expect(patchChangeProblems([...good, "wrangler.jsonc"], "audit-trail", "9001_upgrade_check.sql")[0]).toMatch(/wrangler\.jsonc/);
    expect(patchChangeProblems(good.slice(1), "audit-trail", "9001_upgrade_check.sql")[0]).toMatch(/new migrations none/);
  });
});
