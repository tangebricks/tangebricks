import { describe, expect, it } from "vitest";
import { rollbackReusedCachedBuild } from "../src/rollback-build.ts";

// Story 11.20 review: a rollback says it reused the cached build only when it found the target's stored build and ran
// no assemble(); anything else is not claimed.
describe("rollbackReusedCachedBuild (story 11.20)", () => {
  const target = "a".repeat(64);
  it("is true only for the target's own stored build, with no assemble in between", () => {
    expect(rollbackReusedCachedBuild({ targetBuildHash: target, cachedBuildHash: target, assemblesBefore: 3, assemblesNow: 3 })).toBe(true);
  });
  it("is false without a stored build, for another build, or when an assemble ran", () => {
    expect(rollbackReusedCachedBuild({ targetBuildHash: target, cachedBuildHash: null, assemblesBefore: 0, assemblesNow: 0 })).toBe(false);
    expect(rollbackReusedCachedBuild({ targetBuildHash: target, cachedBuildHash: undefined, assemblesBefore: 0, assemblesNow: 0 })).toBe(false);
    expect(rollbackReusedCachedBuild({ targetBuildHash: target, cachedBuildHash: "", assemblesBefore: 0, assemblesNow: 0 })).toBe(false);
    expect(rollbackReusedCachedBuild({ targetBuildHash: target, cachedBuildHash: "b".repeat(64), assemblesBefore: 0, assemblesNow: 0 })).toBe(false);
    expect(rollbackReusedCachedBuild({ targetBuildHash: target, cachedBuildHash: target, assemblesBefore: 2, assemblesNow: 3 })).toBe(false);
  });
});
