import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { KITS_LOCK_FILE, readKitsLock } from "../packages/deploy/src/kit/fs-source.ts";
import { KitsLockSchema } from "../packages/deploy/src/kit/manifest.ts";
import type { KitPin } from "../packages/deploy/src/kit/manifest.ts";
import { appendPin } from "../scripts/kit-build.ts";

// Story 11.2: packages/deploy/kits.lock.json is append-only. A released kit's pin is what a hosted Studio composes with
// for builds of that release and what a rollback replays, so an entry is never changed or removed.

/** The lock as committed on a base ref, or null when git or the ref is not there (a shallow checkout). */
function lockAt(ref: string): KitPin[] | null {
  try {
    const text = execFileSync("git", ["show", `${ref}:packages/deploy/kits.lock.json`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return KitsLockSchema.parse(JSON.parse(text)).kits;
  } catch {
    return null;
  }
}

const pin = (kitHash: string, catalogVersion = "c".repeat(64)): KitPin => ({ catalogVersion, kitHash, release: "v0.0.0", bricks: { a: "1.0.0" } });

describe("kits.lock.json (story 11.2)", () => {
  test("is valid, and every kit hash is listed once", () => {
    const { kits } = readKitsLock(KITS_LOCK_FILE);
    for (const k of kits) expect(k.kitHash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Set(kits.map((k) => k.kitHash)).size).toBe(kits.length);
  });

  test("only appends to what main and the base branch committed: no entry is changed or removed", () => {
    const now = readKitsLock(KITS_LOCK_FILE).kits;
    for (const ref of ["origin/main", "origin/ui/studio-redesign"]) {
      const base = lockAt(ref);
      if (base === null) continue;
      expect(now.slice(0, base.length), `the lock must start with ${ref}'s entries, unchanged`).toEqual(base);
    }
  });

  test("appendPin adds a new kit, keeps several kits for one catalog, and never duplicates one", () => {
    const one = appendPin({ kits: [] }, pin("1".repeat(64)));
    expect(one.added).toBe(true);
    const two = appendPin(one, pin("2".repeat(64)));
    expect(two.kits.map((k) => k.kitHash)).toEqual(["1".repeat(64), "2".repeat(64)]);
    const again = appendPin(two, pin("2".repeat(64)));
    expect(again).toEqual({ kits: two.kits, added: false });
  });
});
