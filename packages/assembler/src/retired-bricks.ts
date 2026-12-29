import type { Catalog } from "./schemas.ts";

// Bricks that were in the catalog once and were taken out for good (bricks/retired-bricks.json, in the catalog as
// `retired`). A saved project may still name one, so everything that meets a brick id the catalog does not have asks
// here before calling it unknown: the person is told what happened to the brick and which one replaces it, instead of a
// list of every brick there is.
export interface RetiredBrick {
  /** The brick to use instead. */
  readonly replacement: string;
}

/** The retired brick with this id, or undefined for a brick the catalog has or never had. */
export function retiredBrick(id: string, catalog: Pick<Catalog, "bricks" | "retired">): RetiredBrick | undefined {
  if (Object.hasOwn(catalog.bricks, id) || !Object.hasOwn(catalog.retired ?? {}, id)) return undefined;
  return catalog.retired![id];
}

/** The message for a brick id the catalog does not have: a retired brick names its replacement, any other is unknown. */
export function missingBrickMessage(id: string, catalog: Pick<Catalog, "bricks" | "retired">): string {
  const retired = retiredBrick(id, catalog);
  if (retired)
    return `brick "${id}" was retired and is no longer in the catalog: use "${retired.replacement}" instead, and remove "${id}" from a project that lists it`;
  return `unknown brick "${id}" (available: ${Object.keys(catalog.bricks).sort().join(", ") || "none"})`;
}
