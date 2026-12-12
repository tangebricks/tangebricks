import {
  BrainIcon,
  ChatCircleTextIcon,
  CodeIcon,
  CoinsIcon,
  CubeIcon,
  DatabaseIcon,
  LightningIcon,
  PlugsConnectedIcon,
  ShieldCheckIcon,
  UserCircleIcon,
} from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { brickMatchesSearch } from "../../brick-search.ts";
import { BRICK_CATEGORY_IDS } from "../../navigation.ts";
import type { BricksTab } from "../../navigation.ts";
import type { BrickMaturity, CatalogBrickManifest, CatalogIntegrationManifest, StudioValidationIssue } from "../../types.ts";
import type { BrickCardMaturity, BrickCardState } from "../../ui/brick-card.tsx";

// Story 10.1 (EXPERIENCE.md Bricks): what a brick card shows, from the catalog manifest, the project's bricks and the
// validation issues. Page logic, so ui/brick-card stays free of the catalog's shapes.

/** The categories in the order the page groups them (the URL schema's order): Apps, the curated integrations, last. */
const CATEGORY_ORDER = BRICK_CATEGORY_IDS;

const CATEGORY_ICON: Record<string, Icon> = {
  identity: UserCircleIcon,
  billing: CoinsIcon,
  data: DatabaseIcon,
  automation: LightningIcon,
  communication: ChatCircleTextIcon,
  ai: BrainIcon,
  developer: CodeIcon,
  governance: ShieldCheckIcon,
  apps: PlugsConnectedIcon,
};

/** The tile icon for a category. */
export function categoryIcon(category: string): Icon {
  return CATEGORY_ICON[category] ?? CubeIcon;
}

/** A brick's category; a manifest without one is a developer tool, as the legacy page filed it. */
export function brickCategory(manifest: CatalogBrickManifest): string {
  return manifest.ui?.category ?? "developer";
}

/** What the tier is read from: a brick's or a curated integration's manifest. */
interface TieredManifest {
  ui?: { maturity?: BrickMaturity; derivedTier?: BrickMaturity; evidence?: { gitSha?: string } };
}

/**
 * The tier a brick (or a curated integration) is shown at: the derived tier when the catalog has one, else the declared maturity, with a
 * "production" claim that has evidence but no derived tier shown as unverified (the legacy badge's rule).
 */
function effectiveTier(manifest: TieredManifest): BrickMaturity | "unverified" {
  const ui = manifest.ui;
  if (ui?.derivedTier) return ui.derivedTier;
  if (ui?.evidence?.gitSha) return ui.maturity === "production" ? "unverified" : (ui.maturity ?? "experimental");
  if (ui?.maturity === "beta" || ui?.maturity === "experimental") return ui.maturity;
  return "unverified";
}

/** The maturity tag a card shows: none for a production brick (its version shows instead). */
export function cardMaturity(manifest: TieredManifest): BrickCardMaturity | null {
  const tier = effectiveTier(manifest);
  return tier === "production" ? null : (tier as BrickCardMaturity);
}

/** True when the catalog hides the brick unless "Include experimental" is on. */
function isExperimental(manifest: CatalogBrickManifest): boolean {
  return (manifest.ui?.derivedTier ?? manifest.ui?.maturity ?? "experimental") === "experimental";
}

/** On, Needs setup (on, with something to fix) or Off. */
export function brickState(brickId: string, enabledIds: ReadonlySet<string>, issues: readonly StudioValidationIssue[]): BrickCardState {
  if (!enabledIds.has(brickId)) return "off";
  return issues.some((issue) => issue.brickId === brickId) ? "needs-setup" : "on";
}

export interface BrickFilters {
  tab: BricksTab;
  query: string;
  /** A category id, or "" for all. */
  category: string;
  experimental: boolean;
}

/** The bricks a tab lists, filtered and sorted by name: In your app the project's (whatever their maturity), Catalog all. */
export function visibleBricks(manifests: readonly CatalogBrickManifest[], enabledIds: ReadonlySet<string>, filters: BrickFilters): CatalogBrickManifest[] {
  if (filters.tab === "imported") return [];
  return manifests
    .filter((m) => (filters.tab === "app" ? enabledIds.has(m.id) : filters.experimental || !isExperimental(m) || enabledIds.has(m.id)))
    .filter((m) => !filters.category || brickCategory(m) === filters.category)
    .filter((m) => brickMatchesSearch(m, filters.query))
    .sort((a, b) => (a.ui?.displayName ?? a.id).localeCompare(b.ui?.displayName ?? b.id));
}

/** The curated integrations Catalog lists under Apps (read-only), filtered like the bricks. */
export function visibleApps(integrations: readonly CatalogIntegrationManifest[], filters: BrickFilters): CatalogIntegrationManifest[] {
  if (filters.tab !== "catalog") return [];
  if (filters.category && filters.category !== "apps") return [];
  const q = filters.query.trim().toLowerCase();
  return integrations
    .filter((m) => filters.experimental || (m.ui?.derivedTier ?? m.ui?.maturity ?? "beta") !== "experimental")
    .filter((m) => {
      if (!q) return true;
      const name = (m.ui?.displayName ?? m.ui?.title ?? m.app).toLowerCase();
      return m.app.toLowerCase().includes(q) || name.includes(q) || (m.ui?.summary ?? "").toLowerCase().includes(q);
    })
    .sort((a, b) => a.app.localeCompare(b.app));
}

/** Bricks grouped by category, in CATEGORY_ORDER (unknown categories after, by id). */
export function groupByCategory(manifests: readonly CatalogBrickManifest[]): Array<{ category: string; bricks: CatalogBrickManifest[] }> {
  const groups = new Map<string, CatalogBrickManifest[]>();
  for (const m of manifests) {
    const category = brickCategory(m);
    groups.set(category, [...(groups.get(category) ?? []), m]);
  }
  return [...groups.entries()].sort(([a], [b]) => categoryRank(a) - categoryRank(b) || a.localeCompare(b)).map(([category, bricks]) => ({ category, bricks }));
}

/** The chips a tab offers: the categories its bricks (ignoring the category filter) fall in, plus Apps on Catalog. */
export function tabCategories(manifests: readonly CatalogBrickManifest[], enabledIds: ReadonlySet<string>, filters: BrickFilters, hasApps: boolean): string[] {
  const unfiltered = visibleBricks(manifests, enabledIds, { ...filters, category: "", query: "" });
  const present = new Set(unfiltered.map(brickCategory));
  if (filters.tab === "catalog" && hasApps) present.add("apps");
  // A category the URL names stays offered, so its pressed chip can be pressed off.
  if (filters.category) present.add(filters.category);
  return [...present].sort((a, b) => categoryRank(a) - categoryRank(b) || a.localeCompare(b));
}

function categoryRank(category: string): number {
  const i = (CATEGORY_ORDER as readonly string[]).indexOf(category);
  return i === -1 ? CATEGORY_ORDER.length : i;
}
