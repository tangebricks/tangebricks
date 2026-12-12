// Story 11.20 review: the promote banner says only what the promote answer says. A field it leaves out is unknown:
// "unknown" for the old sandbox, no build claim at all, never success or failure assumed.
import { describe, expect, it } from "vitest";
import { promotedBuildClaim, promotedByocFacts, sandboxDestroyedWord } from "../src/shell/promoted-byoc.ts";

const base = { buildHash: "b".repeat(64), sandboxBuildHash: "b".repeat(64) };

describe("the promote banner's facts (story 11.20)", () => {
  it("reads what the answer says", () => {
    const rebuilt = promotedByocFacts({
      ...base,
      byocBuildHash: "c".repeat(64),
      byocDeploy: { url: "https://x.example" },
      oldSandboxDestroyed: true,
      assembleCalledDuringPromote: true,
    });
    expect(rebuilt).toMatchObject({ byocBuildHash: "c".repeat(64), url: "https://x.example", oldSandboxDestroyed: true, assembleCalledDuringPromote: true });
    expect(sandboxDestroyedWord(rebuilt)).toBe("true");
    expect(promotedBuildClaim(rebuilt)).toBe("rebuilt");
    const reused = promotedByocFacts({ ...base, oldSandboxDestroyed: false, assembleCalledDuringPromote: false });
    expect(sandboxDestroyedWord(reused)).toBe("false");
    expect(promotedBuildClaim(reused)).toBe("reused");
  });

  it("a missing field is unknown: no destroyed or kept sandbox claimed, no build claim", () => {
    const silent = promotedByocFacts(base);
    expect(silent).toEqual({ ...base, byocBuildHash: base.buildHash, url: "", oldSandboxDestroyed: null, assembleCalledDuringPromote: null });
    expect(sandboxDestroyedWord(silent)).toBe("unknown");
    expect(promotedBuildClaim(silent)).toBeNull();
    // a value that is not a boolean says nothing either
    const odd = promotedByocFacts({ ...base, oldSandboxDestroyed: "yes", assembleCalledDuringPromote: 0 });
    expect(sandboxDestroyedWord(odd)).toBe("unknown");
    expect(promotedBuildClaim(odd)).toBeNull();
  });
});
