import {
  ClockCounterClockwiseIcon,
  CubeIcon,
  FlowArrowIcon,
  HouseIcon,
  LinkIcon,
  PlugsConnectedIcon,
  PulseIcon,
  GearSixIcon,
  RobotIcon,
  RocketLaunchIcon,
  ListBulletsIcon,
  TableIcon,
  TrayIcon,
  TreeStructureIcon,
} from "@phosphor-icons/react";
import type { BlueprintState, CatalogBrickManifest, RevisionSummary, StudioNavTab, StudioSelection } from "../types.ts";
import type { PaletteGroup, PaletteItem } from "../ui/command-palette.tsx";
import { authorDisplayName } from "../data/people.ts";
import type { People } from "../data/people.ts";

// Story 7.7: what the top bar's search finds. The command palette (7.6) is fed with today's pages and the project's
// bricks, data tables, workflows and their steps, the revisions and the old palette's "Toggle Outline View" action, all
// read from the store. Choosing a page opens it; choosing an object opens its page with it selected (a revision opens
// History with it selected), as the old palette did. `withRecent` keeps what was opened through the palette, so the
// empty palette shows it (component-specs 19).

const PAGES: Array<{ nav: StudioNavTab; label: string; hint: string; icon: typeof HouseIcon }> = [
  { nav: "overview", label: "Overview", hint: "Backend map", icon: HouseIcon },
  { nav: "bricks", label: "Bricks", hint: "Capabilities and catalog", icon: CubeIcon },
  { nav: "data", label: "Data", hint: "Data tables", icon: TableIcon },
  { nav: "workflows", label: "Workflows", hint: "Canvas", icon: FlowArrowIcon },
  { nav: "inbox", label: "Inbox", hint: "Suggested changes to review", icon: TrayIcon },
  { nav: "connections", label: "Connections", hint: "Secrets and Cloudflare", icon: PlugsConnectedIcon },
  { nav: "history", label: "History", hint: "Revisions and ledger", icon: ClockCounterClockwiseIcon },
  { nav: "deploys", label: "Deploys", hint: "Environments and deploy history", icon: RocketLaunchIcon },
  { nav: "monitor", label: "Monitor", hint: "Health, runs and logs", icon: PulseIcon },
  { nav: "agents", label: "Agents", hint: "Connected agents and their scopes", icon: RobotIcon },
  { nav: "settings", label: "Settings", hint: "Project name, members and data retention", icon: GearSixIcon },
  { nav: "connected", label: "Connected apps", hint: "Existing apps on bricks", icon: LinkIcon },
];

export interface PaletteSources {
  projectState: BlueprintState | null;
  catalog: Record<string, CatalogBrickManifest>;
  revisions: RevisionSummary[];
  openPage: (nav: StudioNavTab) => void;
  select: (selection: StudioSelection, nav: StudioNavTab) => void;
  /** Opens Workflows and switches its outline view on or off (Alt+O). */
  toggleOutline: () => void;
  /** Story 12.15: who a revision's author is (the signed-in person, and the org's people), so no id is shown. */
  userId?: string | null;
  people?: People;
}

export function paletteGroups({ projectState, catalog, revisions, openPage, select, toggleOutline, userId = null, people }: PaletteSources): PaletteGroup[] {
  const enabled = new Set(projectState?.bricks.map((b) => b.id) ?? []);
  const brickName = (id: string) => catalog[id]?.ui?.displayName ?? id;
  const bricks = [...enabled, ...Object.keys(catalog).filter((id) => !enabled.has(id))].map((id) => ({
    id: `brick:${id}`,
    label: brickName(id),
    icon: CubeIcon,
    hint: enabled.has(id) ? "On" : "Catalog",
    keywords: [id],
    onSelect: () => select({ kind: "brick", id }, "bricks"),
  }));
  const workflows = projectState?.workflows ?? [];
  return [
    {
      heading: "Pages",
      items: PAGES.map((page) => ({ id: `page:${page.nav}`, label: page.label, hint: page.hint, icon: page.icon, onSelect: () => openPage(page.nav) })),
    },
    { heading: "Bricks", items: bricks },
    {
      heading: "Data tables",
      items: (projectState?.entities ?? []).map((entity) => ({
        id: `table:${entity.name}`,
        label: entity.name,
        icon: TableIcon,
        hint: `${entity.fields.length} ${entity.fields.length === 1 ? "field" : "fields"}`,
        onSelect: () => select({ kind: "entity", id: entity.name }, "data"),
      })),
    },
    {
      heading: "Workflows",
      items: workflows.map((workflow) => ({
        id: `workflow:${workflow.id}`,
        label: workflow.name,
        icon: FlowArrowIcon,
        hint: `${workflow.nodes.length} ${workflow.nodes.length === 1 ? "step" : "steps"}`,
        keywords: [workflow.id],
        onSelect: () => select({ kind: "workflow", id: workflow.id }, "workflows"),
      })),
    },
    {
      heading: "Steps",
      items: workflows.flatMap((workflow) =>
        workflow.nodes.map((node) => ({
          id: `step:${workflow.id}:${node.id}`,
          label: node.label ?? node.id,
          icon: TreeStructureIcon,
          hint: workflow.name,
          keywords: [node.id, node.type],
          onSelect: () => select({ kind: "node", id: node.id, workflowId: workflow.id }, "workflows"),
        })),
      ),
    },
    {
      heading: "Revisions",
      items: [...revisions]
        .sort((a, b) => b.revision - a.revision)
        .map((rev) => ({
          id: `revision:${rev.revision}`,
          label: `Revision #${rev.revision}`,
          icon: ClockCounterClockwiseIcon,
          hint: `${rev.summary ?? "Blueprint update"} (${authorDisplayName(rev.author, userId, people)})`,
          keywords: [`r${rev.revision}`, String(rev.revision), rev.summary ?? ""],
          onSelect: () => select({ kind: "revision", id: String(rev.revision) }, "history"),
        })),
    },
    {
      heading: "Actions",
      items: [
        {
          id: "action:toggle-outline",
          label: "Toggle Outline View",
          icon: ListBulletsIcon,
          hint: "Canvas or keyboard outline",
          shortcut: "Alt+O",
          keywords: ["outline", "workflows"],
          onSelect: toggleOutline,
        },
      ],
    },
  ].filter((group) => group.items.length > 0);
}

/** How many items the empty palette shows. */
const RECENT_LIMIT = 6;

/**
 * Wraps each item so running it records its id, most recent first; returns the groups and the recent items (looked up
 * in today's groups, so an item that no longer exists drops out). Held in memory by the caller, never in the URL or
 * sessionStorage.
 */
export function withRecent(groups: PaletteGroup[], recentIds: string[], remember: (id: string) => void): { groups: PaletteGroup[]; recent: PaletteItem[] } {
  const byId = new Map<string, PaletteItem>();
  const wrapped = groups.map((group) => ({
    ...group,
    items: group.items.map((item) => {
      const tracked = {
        ...item,
        onSelect: () => {
          remember(item.id);
          item.onSelect();
        },
      };
      byId.set(item.id, tracked);
      return tracked;
    }),
  }));
  const recent = recentIds.flatMap((id) => byId.get(id) ?? []).slice(0, RECENT_LIMIT);
  return { groups: wrapped, recent };
}

/** The recent ids after `id` was opened: it moves to the front, with no repeats. */
export function rememberRecent(ids: string[], id: string): string[] {
  return [id, ...ids.filter((x) => x !== id)].slice(0, RECENT_LIMIT * 2);
}
