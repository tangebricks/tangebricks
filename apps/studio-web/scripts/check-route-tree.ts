// Fails when src/routeTree.gen.ts is not what the router generator makes from src/routes (AD-1: the route tree is
// generated only; a hand edit or a route file added without regenerating is caught here and in the unit suite).
//
//   node apps/studio-web/scripts/check-route-tree.ts                  checks src/routeTree.gen.ts
//   node apps/studio-web/scripts/check-route-tree.ts --tree <path>    checks that file instead (the tests' edited copy)
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Generator, getConfig } from "@tanstack/router-generator";
import { GENERATED_ROUTE_TREE, routerPluginOptions } from "./route-tree.ts";

const studioWebRoot = resolve(import.meta.dirname, "..");

/**
 * The route tree the generator makes now, with the plugin's settings. It is written to a scratch file beside the real
 * one (import paths in the tree are relative to it), read back and removed; route files are never rewritten.
 */
export async function generateRouteTree(): Promise<string> {
  const scratch = join(dirname(GENERATED_ROUTE_TREE), `.routeTree.check-${randomBytes(4).toString("hex")}.gen.ts`);
  const { autoCodeSplitting: _autoCodeSplitting, ...generatorOptions } = routerPluginOptions;
  const config = getConfig({ ...generatorOptions, generatedRouteTree: scratch, disableLogging: true }, studioWebRoot);
  try {
    await new Generator({ config, root: studioWebRoot, writeRouteFiles: false }).run();
    return readFileSync(scratch, "utf8");
  } finally {
    rmSync(scratch, { force: true });
  }
}

export function readCommittedRouteTree(path: string = GENERATED_ROUTE_TREE): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

async function main(argv: string[]): Promise<number> {
  const treeIndex = argv.indexOf("--tree");
  const treePath = treeIndex >= 0 && argv[treeIndex + 1] ? resolve(argv[treeIndex + 1]!) : GENERATED_ROUTE_TREE;
  const expected = await generateRouteTree();
  if (readCommittedRouteTree(treePath) !== expected) {
    console.error("check-route-tree: src/routeTree.gen.ts is stale or hand-edited. Run `pnpm --filter @tangebricks/studio-web build` to regenerate it.");
    return 1;
  }
  console.log("check-route-tree: routeTree.gen.ts matches src/routes");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
