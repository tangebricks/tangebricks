// Bricks that were in the catalog once and were taken out for good. A saved project may still name one, so everything
// that meets a brick id the catalog does not have asks here before calling it unknown: the person is told what happened
// to the brick and which one replaces it, instead of a list of every brick there is.
export interface RetiredBrick {
  /** The brick to use instead. */
  readonly replacement: string;
}

const RETIRED_BRICKS: ReadonlyMap<string, RetiredBrick> = new Map([["admin-console", { replacement: "platform-admin" }]]);

/** The ids of every retired brick, sorted. */
export function retiredBrickIds(): string[] {
  return [...RETIRED_BRICKS.keys()].sort();
}

/** The retired brick with this id, or undefined. Ask only about an id the catalog does not have. */
export function retiredBrick(id: string): RetiredBrick | undefined {
  return RETIRED_BRICKS.get(id);
}

/** The message for a brick id the catalog does not have: a retired brick names its replacement, any other is unknown. */
export function missingBrickMessage(id: string, available: readonly string[]): string {
  const retired = RETIRED_BRICKS.get(id);
  if (retired)
    return `brick "${id}" was retired and is no longer in the catalog: use "${retired.replacement}" instead, and remove "${id}" from a project that lists it`;
  return `unknown brick "${id}" (available: ${available.join(", ") || "none"})`;
}
