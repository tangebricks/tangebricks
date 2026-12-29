import { retiredBrick } from "@tangebricks/assembler";
import type { CatalogBrickManifest } from "./types.ts";

/** A stand-in for a retired brick's catalog entry, so the turn-off sheet can open on it; undefined for any other id. */
export function retiredManifest(brickId: string): CatalogBrickManifest | undefined {
  if (!retiredBrick(brickId)) return undefined;
  return {
    manifestVersion: 2,
    kind: "brick",
    id: brickId,
    version: "",
    provides: [],
    requires: [],
    migrations: [],
    routePrefixes: [],
    npmDependencies: {},
    settings: {},
    worker: { package: "", routes: [] },
  };
}
