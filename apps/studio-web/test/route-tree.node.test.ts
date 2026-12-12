// Stories 7.1 and 7.8 (AD-1): src/routeTree.gen.ts is generated from src/routes only; a stale or hand-edited tree fails the
// check (scripts/check-route-tree.ts). Listed in vitest.node-serial.config.ts: the check writes a scratch tree into src/.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readCommittedRouteTree } from "../scripts/check-route-tree.ts";

const script = resolve(import.meta.dirname, "../scripts/check-route-tree.ts");
const runCheck = (...extra: string[]) => spawnSync(process.execPath, [script, ...extra], { encoding: "utf8" });

describe("route tree", () => {
  it("has a route for every page and selection (story 7.8), sign-in, and a not-found splat", () => {
    const tree = readCommittedRouteTree();
    for (const path of [
      "/",
      "/$",
      "/sign-in",
      "/p/$project/overview",
      "/p/$project/bricks/$brickId",
      "/p/$project/data/$table",
      "/p/$project/workflows/$workflowId",
      "/p/$project/connections",
      "/p/$project/history/$revision",
      "/o/$org/connected",
    ]) {
      expect(tree).toContain(`| "${path}"`);
    }
  });

  it("the check passes on the committed tree", () => {
    const result = runCheck();
    expect(result.status).toBe(0);
  });

  it("the check fails on a hand-edited routeTree.gen.ts", () => {
    // A copy in an OS temp folder, so the committed tree is never touched.
    const dir = mkdtempSync(join(tmpdir(), "route-tree-check-"));
    try {
      const edited = join(dir, "routeTree.gen.ts");
      writeFileSync(edited, readCommittedRouteTree().replace('path: "/overview"', 'path: "/home"'));
      const result = runCheck("--tree", edited);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("stale or hand-edited");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
