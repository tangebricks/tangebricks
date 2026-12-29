import { retiredBrick } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import type { Op } from "./ops.ts";
import type { BlueprintState } from "./schema.ts";

/**
 * The catalog to replay a project's stored revisions with. A stored change was checked when it was made, and a brick may
 * have been retired since: replaying "turn on admin-console" against today's catalog would be refused, and every later
 * revision of that project with it. So each retired brick the catalog no longer has gets an entry that takes the id and
 * adds nothing (no routes, tables, settings or steps). Use it only to rebuild history: a new change, readiness and the
 * assembler get the real catalog, where a retired brick is refused.
 */
export function replayCatalog(catalog: Catalog): Catalog {
  const retired = Object.keys(catalog.retired ?? {}).filter((id) => !catalog.bricks[id]);
  if (retired.length === 0) return catalog;
  return { ...catalog, bricks: { ...catalog.bricks, ...Object.fromEntries(retired.map((id) => [id, retiredEntry(id)])) } };
}

/**
 * The ops of a revert, for the real catalog. A revert is every stored inverse since the target, so one that goes past a
 * retired brick's whole time in the project turns it on and off again on the way, and that would be refused although
 * neither end has the brick. Such a detour is left out: what stays is the one remove_brick, when the project has the
 * brick and the target does not. When the revert would bring a retired brick back, its ops stay and are refused.
 */
export function revertOpsPastRetired(ops: readonly Op[], state: BlueprintState, catalog: Catalog): Op[] {
  const brickOf = (op: Op): string | undefined => ("brickId" in op && typeof op.brickId === "string" ? op.brickId : undefined);
  let kept = [...ops];
  for (const id of Object.keys(catalog.retired ?? {})) {
    if (!retiredBrick(id, catalog)) continue;
    const toggles = kept.filter((op) => (op.type === "enable_brick" || op.type === "remove_brick") && op.brickId === id);
    const before = state.bricks.some((b) => b.id === id);
    const last = toggles.at(-1);
    const after = last ? last.type === "enable_brick" : before;
    if (after && !before) continue;
    const removal = before && !after ? kept.findIndex((op) => op.type === "remove_brick" && op.brickId === id) : -1;
    kept = kept.filter((op, i) => brickOf(op) !== id || i === removal);
  }
  // Nothing else changed since the target: the revert is still recorded, as a revision that changes nothing.
  if (kept.length === 0 && ops[0]) return [{ opId: ops[0].opId, type: "set_metadata", metadata: {} }];
  return kept;
}

function retiredEntry(id: string): Catalog["bricks"][string] {
  return {
    manifest: {
      manifestVersion: 2,
      kind: "brick",
      id,
      version: "0.0.0",
      trust: "untrusted",
      isolation: "none",
      provides: [],
      requires: [],
      migrations: [],
      routePrefixes: [],
      npmDependencies: {},
      settings: {},
      worker: { package: `@tangebricks/${id}`, routes: [] },
    },
    files: {},
  };
}
