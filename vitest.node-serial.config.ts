import { defineConfig } from "vitest/config";

// Node tests that run the repository's own gates (knip, dependency-cruiser, oxlint, lefthook) against the real tree, seed
// files into it, or read and write its shared evidence state (.evidence-run/, evidence/, the git index). Run in
// parallel with each other or with the rest of the suite they collide: a seed one test drops into bricks/ is an unused
// file to knip, a boundary violation to dependency-cruiser and a changed input to the proof hash another test computes.
//
// So they run here, one file at a time (fileParallelism: false), and only after every other project has finished
// (groupOrder 1; the other projects keep the default 0). The node project excludes them. A file that seeds the tree or
// spawns a whole-repo tool belongs in this list.
export const SERIAL_NODE_TESTS = [
  // Story 7.1: the route-tree check writes a scratch tree into apps/studio-web/src (removed in a finally).
  "apps/studio-web/test/route-tree.node.test.ts",
  // Story 7.3: a whole production Vite build (in memory); its router plugin regenerates src/routeTree.gen.ts in place.
  "apps/studio-web/test/gallery-production-build.node.test.ts",
  "scripts/test/evidence-clean-tree.node.test.ts",
  "scripts/test/evidence-refresh-run.node.test.ts",
  "scripts/test/evidence-stamp.node.test.ts",
  "scripts/test/import-boundaries.node.test.ts",
  "scripts/test/knip-gate.node.test.ts",
  "scripts/test/lefthook-hooks.node.test.ts",
  "scripts/test/oxlint-gate.node.test.ts",
  "scripts/test/oxlint-types-gate.node.test.ts",
  "scripts/test/proof-check.tamper.node.test.ts",
];

export default defineConfig({
  test: {
    name: "node-serial",
    environment: "node",
    setupFiles: ["./apps/studio-api/test/miniflare-dispose-guard.ts", "./test/support/assertion-counter.ts"],
    include: SERIAL_NODE_TESTS,
    fileParallelism: false,
    sequence: { groupOrder: 1 },
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
