import { useRouterState } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";
import type { StudioNavTab } from "../types.ts";
import type { SidebarTarget } from "./sidebar-items.ts";

// Story 7.13 (review): a sidebar item for a real page goes back to the last place visited on that page, in this project,
// in this tab's session: the same path and search (the selection, the step, the tab, the drawer, the filters). The
// memory lives in this module only (not sessionStorage, not the store), keyed by project (or org, for the org's pages)
// and page, so a reload starts fresh. The environment and the suggested change under review are not remembered: the
// sidebar always takes them from now (sidebarTarget). The page shown now gets no memory, so its item goes to its root.

/** The route each page's places are on, with its params and the page it belongs to. */
const PAGE_ROUTES: Record<string, { page: StudioNavTab; scope: "project" | "org" }> = {
  "/p/$project/overview": { page: "overview", scope: "project" },
  "/p/$project/bricks": { page: "bricks", scope: "project" },
  "/p/$project/bricks/$brickId": { page: "bricks", scope: "project" },
  "/p/$project/data": { page: "data", scope: "project" },
  "/p/$project/data/$table": { page: "data", scope: "project" },
  "/p/$project/workflows": { page: "workflows", scope: "project" },
  "/p/$project/workflows/$workflowId": { page: "workflows", scope: "project" },
  "/p/$project/history": { page: "history", scope: "project" },
  "/p/$project/history/$revision": { page: "history", scope: "project" },
  "/p/$project/inbox": { page: "inbox", scope: "project" },
  "/p/$project/inbox/$itemId": { page: "inbox", scope: "project" },
  "/p/$project/connections": { page: "connections", scope: "project" },
  "/p/$project/deploys": { page: "deploys", scope: "project" },
  "/p/$project/monitor": { page: "monitor", scope: "project" },
  "/p/$project/agents": { page: "agents", scope: "project" },
  "/p/$project/settings": { page: "settings", scope: "project" },
  "/o/$org/connected": { page: "connected", scope: "org" },
};

/**
 * Search params that are never remembered: the sidebar carries the current ones, and a new project's flag and the
 * Connect an agent sheet (story 11.14) are one-off.
 */
const NOT_REMEMBERED = new Set(["env", "proposal", "newProject", "connect"]);

const places = new Map<string, SidebarTarget>();
let version = 0;
const listeners = new Set<() => void>();

function keyOf(scope: string, page: StudioNavTab): string {
  return `${scope}\u0000${page}`;
}

/** Remembers the place a route match is at, when it is one of a page's routes; anything else is ignored. */
export function rememberPlace(routeId: string, params: Record<string, unknown>, search: Record<string, unknown>): void {
  const route = PAGE_ROUTES[routeId];
  if (!route) return;
  const scope = route.scope === "org" ? params.org : params.project;
  if (typeof scope !== "string" || scope.length === 0) return;
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(search)) {
    if (!NOT_REMEMBERED.has(key) && typeof value === "string" && value.length > 0) kept[key] = value;
  }
  const stringParams: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) if (typeof value === "string") stringParams[key] = value;
  const place = { to: routeId, params: stringParams, search: kept } as SidebarTarget;
  const key = keyOf(scope, route.page);
  const before = places.get(key);
  if (before && JSON.stringify(before) === JSON.stringify(place)) return;
  places.set(key, place);
  version += 1;
  for (const listener of listeners) listener();
}

/** The last place visited on a page of this project (or org, for Connected apps); undefined before the first visit. */
export function rememberedPlace(project: string | null, org: string, page: StudioNavTab): SidebarTarget | undefined {
  const scope = page === "connected" ? org : project;
  return scope ? places.get(keyOf(scope, page)) : undefined;
}

/** Forgets every place (tests). */
export function forgetPlaces(): void {
  places.clear();
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders the caller when a place is remembered. */
export function useRememberedPlacesVersion(): number {
  return useSyncExternalStore(
    subscribe,
    () => version,
    () => version,
  );
}

/** Remembers each place the router settles on. Needs a router: render it only under one. */
export function RememberSidebarPlaces(): null {
  const leaf = useRouterState({
    select: (s) => {
      const match = s.matches[s.matches.length - 1];
      return match ? `${match.routeId}\u0000${JSON.stringify(match.params)}\u0000${JSON.stringify(match.search)}` : "";
    },
  });
  useEffect(() => {
    if (!leaf) return;
    const [routeId = "", params = "{}", search = "{}"] = leaf.split("\u0000");
    rememberPlace(routeId, JSON.parse(params) as Record<string, unknown>, JSON.parse(search) as Record<string, unknown>);
  }, [leaf]);
  return null;
}
