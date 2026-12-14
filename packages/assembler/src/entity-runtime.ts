import type { EntityToolsConfig } from "@tangebricks/sdk";
import type { BrickManifestFile } from "./schemas.ts";

// Story 4.17: what of an assembled app follows its declared entities when it starts rather than when it is assembled.
// The entry imports src/entities.json, and from it:
//   - mounts each guard path that names `{entity}` once per declared entity (`useOnPath`), with the API-key identity and
//     the approval gates on the same paths, so a table added to entities.json later is guarded like the others;
//   - derives the entity MCP tools (sdk `withEntityTools`, with the config `entityToolsConfig` decides here), so an agent
//     sees every table. mcp-tools.json holds the brick tools only.

const ENTITY_PLACEHOLDER = "{entity}";
const IDENTITY_CAPABILITY = ["user", "identity"].join("-");
/** A stand-in entity name: every entity is served by the same route factory under the same guard paths. */
const ANY_ENTITY = "__any_entity__";

/** Whether a guard path is expanded once per declared entity. */
export function namesEntity(path: string): boolean {
  return path.includes(ENTITY_PLACEHOLDER);
}

/**
 * One `app.use` of `handler` on a path; for a path naming `{entity}`, one per entity of entities.json, at start. The entry
 * must import `entities` from "./entities.json" when any path names `{entity}`.
 */
export function useOnPath(path: string, handler: string): string {
  if (!namesEntity(path)) return `app.use(${JSON.stringify(path)}, ${handler});`;
  return `for (const entity of entities) app.use(${JSON.stringify(path)}.replaceAll(${JSON.stringify(ENTITY_PLACEHOLDER)}, entity.name), ${handler});`;
}

function takesEntities(manifest: BrickManifestFile): boolean {
  return manifest.worker.routes.some((r) => Object.values(r.options).some((v) => typeof v === "object" && v !== null && "$entities" in v));
}

/**
 * Story 3.8 rules for the entity tools, decided once for every entity: the brick serving the entity routes guards them
 * with a workspace guard (so the API-key identity, mounted on every guarded path, runs there), and it is not the brick
 * that authenticates MCP callers. `collection` and `item` say which routes the guard paths cover. Undefined: no entity
 * tools (no entity brick, no workspace guard, or no key authenticator with an identity alternative).
 */
export function entityToolsConfig(ordered: ReadonlyArray<{ id: string; manifest: BrickManifestFile }>, authBrick: string): EntityToolsConfig | undefined {
  const keyBrick = ordered.find((b) => b.id === authBrick);
  if (!keyBrick?.manifest.worker.identityAlternative) return undefined;
  const entityBrick = ordered.find((b) => takesEntities(b.manifest));
  if (!entityBrick || entityBrick.id === authBrick) return undefined;
  const route = entityBrick.manifest.worker.routes.find((r) => Object.values(r.options).some((v) => typeof v === "object" && v !== null && "$entities" in v));
  if (!route?.guardWith || route.guardWith === IDENTITY_CAPABILITY) return undefined;
  const mount = route.mountAt.replace(/\/+$/, "");
  const guarded = route.guardPaths.map((p) => p.replaceAll(ENTITY_PLACEHOLDER, ANY_ENTITY));
  const covers = (concrete: string) => guarded.some((g) => g === concrete || (g.endsWith("/*") && concrete.startsWith(g.slice(0, -1))));
  const collection = covers(`${mount}/${ANY_ENTITY}`);
  const item = covers(`${mount}/${ANY_ENTITY}/x`);
  if (!collection && !item) return undefined;
  return { mount, brick: entityBrick.id, collection, item };
}

/**
 * Story 4.18: the route names an entity may not take: every brick's route prefixes in the catalog (not only the enabled
 * ones, so enabling a brick later cannot clash with a table) and the health and readiness probes. The assembler checks a
 * blueprint's entities against it; eject hands it to the app's `npm run add-entity`, which checks an added table.
 */
export function reservedRouteNames(catalog: { bricks: Record<string, { manifest: Pick<BrickManifestFile, "routePrefixes"> }> }): string[] {
  return [...new Set([...Object.values(catalog.bricks).flatMap((b) => b.manifest.routePrefixes), "healthz", "readyz"])].sort();
}
