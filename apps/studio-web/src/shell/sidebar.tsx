import { useId, useSyncExternalStore } from "react";
import tokens from "../design/tokens.json";
import type { StudioNavTab } from "../types.ts";
import { PhoneViewItem } from "../phone/view-switch.tsx";
import { cn } from "../ui/lib/utils.ts";
import { NavItem } from "../ui/nav-item.tsx";
import { SIDEBAR_GROUPS, SIDEBAR_ITEMS, isSidebarItemCurrent, sidebarTarget } from "./sidebar-items.ts";
import type { SidebarContext, SidebarItem, SidebarTarget } from "./sidebar-items.ts";

// Story 7.13 (EXPERIENCE.md Shell, component-specs 6, DESIGN.md Layout): the grouped sidebar beside the main area, under
// the top bar. Build, Review and Ship each have a small sentence-case label followed by a hairline; Settings is pinned at
// the bottom. Items are icon + label + an optional count (the Inbox count is a platinum badge, "99+" above 99). The
// item whose own page is shown is the current one (`aria-current="page"`).
// Below 1280px (the `sidebar` breakpoint) it collapses to icons: tooltips carry the labels and the count is a dot. The
// project switcher is in the top bar, not here. Props only: StudioShell reads the store and passes the data.

export interface SidebarProps {
  /** What the links are built from; with no project, the project's items are shown disabled. */
  context: Omit<SidebarContext, "project"> & { project: string | null };
  /** The page shown now (the store mirrors the route). */
  shownPage: StudioNavTab | null;
  /** Pending suggested changes plus approval requests. */
  inboxCount: number;
  /** The approval requests could not be listed: the count is partly unknown and says so. */
  inboxCountUnknown?: boolean;
  /** Icons only (below 1280px; see useSidebarCollapsed). */
  collapsed: boolean;
  /** The last place visited on each page (sidebar-memory.ts); a page with none links to its root. */
  places?: Partial<Record<StudioNavTab, SidebarTarget>>;
  /** The landmark's name; each sidebar on one page needs its own. */
  label?: string;
}

/** The `sidebar` breakpoint (tokens.json): below it the sidebar shows icons only. */
const SIDEBAR_BREAKPOINT = tokens.breakpoint.sidebar.$value.value;
const NARROW_QUERY = `(max-width: ${SIDEBAR_BREAKPOINT - 0.02}px)`;

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const mql = window.matchMedia(NARROW_QUERY);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}

function isNarrow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;
}

/** True while the window is narrower than the `sidebar` breakpoint (1280px). */
export function useSidebarCollapsed(): boolean {
  return useSyncExternalStore(subscribe, isNarrow, () => false);
}

function Item({ item, context, shownPage, inboxCount, inboxCountUnknown, collapsed, places }: { item: SidebarItem } & SidebarProps) {
  const common = {
    icon: item.icon,
    label: item.label,
    current: isSidebarItemCurrent(item, shownPage),
    collapsed,
    count: item.id === "inbox" ? inboxCount : undefined,
    countLabel: item.id === "inbox" ? "to review" : undefined,
    countUnknown: item.id === "inbox" ? inboxCountUnknown === true : undefined,
    "data-testid": `sidebar-item-${item.id}`,
  };
  const project = context.project;
  if (item.id !== "connected-apps" && project === null) return <NavItem {...common} to="/" disabled />;
  // The current item goes to its page's root; another real item goes back to where its page was left.
  const remembered = item.page !== shownPage ? places?.[item.page] : undefined;
  const target = sidebarTarget(item.id, { ...context, project: project ?? "" }, remembered);
  switch (target.to) {
    case "/o/$org/connected":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/overview":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/bricks":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/bricks/$brickId":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/data":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/data/$table":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/workflows":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/workflows/$workflowId":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/history":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/history/$revision":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/inbox":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/inbox/$itemId":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/deploys":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/monitor":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/agents":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/settings":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
    case "/p/$project/connections":
      return <NavItem {...common} to={target.to} params={target.params} search={target.search} />;
  }
}

export function Sidebar(props: SidebarProps) {
  const { collapsed, label = "Studio" } = props;
  // Group label ids are per instance: the gallery shows several sidebars on one page.
  const idPrefix = useId();
  const pinned = SIDEBAR_ITEMS.filter((item) => item.group === "pinned");
  return (
    <nav
      aria-label={label}
      data-testid="studio-sidebar"
      data-collapsed={collapsed ? "true" : "false"}
      className={cn(
        "flex shrink-0 flex-col justify-between gap-4 overflow-y-auto border-r border-border-1 bg-surface-0 py-3",
        collapsed ? "w-sidebar-collapsed-width px-2" : "w-sidebar-width px-3",
      )}
    >
      <div className="flex flex-col gap-4">
        {SIDEBAR_GROUPS.map((group) => (
          <div
            key={group.id}
            role="group"
            aria-labelledby={`${idPrefix}-group-${group.id}`}
            data-testid={`sidebar-group-${group.id}`}
            className="flex flex-col gap-0.5"
          >
            <div className={cn("flex items-center gap-2 pb-1", collapsed ? "px-1" : "px-2.5")}>
              <span id={`${idPrefix}-group-${group.id}`} className={cn("type-caption text-text-muted", collapsed && "sr-only")}>
                {group.label}
              </span>
              <span aria-hidden="true" className="h-px flex-1 bg-border-1" />
            </div>
            <ul className="flex flex-col gap-0.5">
              {SIDEBAR_ITEMS.filter((item) => item.group === group.id).map((item) => (
                <li key={item.id}>
                  <Item item={item} {...props} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <ul className="flex flex-col gap-0.5 border-t border-border-1 pt-3">
        {pinned.map((item) => (
          <li key={item.id}>
            <Item item={item} {...props} />
          </li>
        ))}
        <PhoneViewItem collapsed={collapsed} />
      </ul>
    </nav>
  );
}
