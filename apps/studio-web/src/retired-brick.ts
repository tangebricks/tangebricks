import type { RetiredBrick } from "@tangebricks/assembler";
// The attribute lets Node load this file too: the browser specs import the copy, which reads the retired list.
import catalogDataJson from "./catalog-data.json" with { type: "json" };
import type { CatalogBrickManifest } from "./types.ts";

/** The bricks taken out of the catalog for good, with what replaces each (bricks/retired-bricks.json). */
export const RETIRED_BRICKS: Readonly<Record<string, RetiredBrick>> = (catalogDataJson as { retired: Record<string, RetiredBrick> }).retired;

/** The retired brick with this id, or undefined for any other id. */
export function retiredBrick(brickId: string): RetiredBrick | undefined {
  return Object.hasOwn(RETIRED_BRICKS, brickId) ? RETIRED_BRICKS[brickId] : undefined;
}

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
