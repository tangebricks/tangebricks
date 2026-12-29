import { retiredBrickIds } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";

/**
 * The catalog to replay a project's stored revisions with. A stored change was checked when it was made, and a brick may
 * have been retired since: replaying "turn on admin-console" against today's catalog would be refused, and every later
 * revision of that project with it. So each retired brick the catalog no longer has gets an entry that takes the id and
 * adds nothing (no routes, tables, settings or steps). Use it only to rebuild history: a new change, readiness and the
 * assembler get the real catalog, where a retired brick is refused.
 */
export function replayCatalog(catalog: Catalog): Catalog {
  const retired = retiredBrickIds().filter((id) => !catalog.bricks[id]);
  if (retired.length === 0) return catalog;
  return { ...catalog, bricks: { ...catalog.bricks, ...Object.fromEntries(retired.map((id) => [id, retiredEntry(id)])) } };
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
