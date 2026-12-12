// Story 4.5: `node scripts/create-live.ts --from-npm <version>`, the post-publish drill. Its argument and the evidence
// file it writes, offline (the drill itself is live: the owner runs it after the tag's publish).
import { describe, expect, test } from "vitest";
import { fromNpmVersion, resultFileFor } from "../create-live.ts";

describe("create:live --from-npm", () => {
  test("takes a published version, plain or pre-release; absent means the 4.4 drill (a local Verdaccio)", () => {
    expect(fromNpmVersion(["--env-file", "x", "--state-dir", "y"])).toBeUndefined();
    expect(fromNpmVersion(["--from-npm", "0.6.0-rc.1", "--state-dir", "y"])).toBe("0.6.0-rc.1");
    expect(fromNpmVersion(["--state-dir", "y", "--from-npm", "0.6.0"])).toBe("0.6.0");
  });

  test("refuses a missing or malformed version, and a dist-tag in its place", () => {
    for (const argv of [
      ["--from-npm"],
      ["--from-npm", "--keep"],
      ["--from-npm", "latest"],
      ["--from-npm", "v0.6.0"],
      ["--from-npm", "0.6"],
      ["--from-npm", "^0.6.0"],
    ])
      expect(() => fromNpmVersion(argv), argv.join(" ")).toThrow(/--from-npm needs a version/);
  });

  test("writes its own evidence file and never the 4.4 drill's", () => {
    expect(resultFileFor(undefined)).toBe("create-live-result.json");
    expect(resultFileFor("0.6.0-rc.1")).toBe("create-live-npm-result.json");
    expect(resultFileFor("0.6.0")).not.toBe(resultFileFor(undefined));
  });
});
