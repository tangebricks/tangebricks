// The router generator's settings, shared by vite.config.ts, the e2e Vite server (e2e/global-setup.ts) and the
// route-tree check, so all three generate the same src/routeTree.gen.ts (AD-1: generated only, never hand-edited).
import { resolve } from "node:path";

const studioWebRoot = resolve(import.meta.dirname, "..");

const ROUTES_DIRECTORY = resolve(studioWebRoot, "src/routes");
export const GENERATED_ROUTE_TREE = resolve(studioWebRoot, "src/routeTree.gen.ts");

export const routerPluginOptions = {
  target: "react" as const,
  routesDirectory: ROUTES_DIRECTORY,
  generatedRouteTree: GENERATED_ROUTE_TREE,
  quoteStyle: "double" as const,
  semicolons: true,
  autoCodeSplitting: false,
};
