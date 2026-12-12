import { Tabs } from "@base-ui/react/tabs";
import type { ReactNode } from "react";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Tabs (component-specs 8, the page header's tabs; story 11.6): a row of tabs over a hairline, the selected one marked
// with a platinum line (a checked state). The arrow keys move between tabs and choose one. The page holds the value (in
// the URL's search). PageHeader draws its tabs with TabList; a page whose tabs sit lower than its header (Monitor's,
// under its health cards) uses TabBar, which renders the selected tab's content as the tab panel the tabs control.

export interface TabItem {
  value: string;
  label: string;
  /** A count after the label, in tabular numbers. */
  count?: number;
}

/** The tab row; it must sit inside a Base UI `Tabs.Root` (PageHeader's or TabBar's). */
export function TabList({ label, items }: { label: string; items: TabItem[] }) {
  return (
    <Tabs.List aria-label={label} activateOnFocus className="flex min-w-0 gap-1 border-b border-border-1">
      {items.map((tab) => (
        <Tabs.Tab
          key={tab.value}
          value={tab.value}
          className={cn(
            "relative flex h-control-height shrink-0 items-center gap-2 rounded px-3 type-label whitespace-nowrap text-text-secondary hover:text-text-primary",
            "data-active:text-text-primary data-active:after:absolute data-active:after:inset-x-3 data-active:after:-bottom-px data-active:after:border-b-2 data-active:after:border-platinum",
            HOVER_MOTION,
            FOCUS_RING,
          )}
        >
          {tab.label}
          {tab.count !== undefined ? <span className="type-caption text-text-muted tabular-nums">{tab.count}</span> : null}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  );
}

export interface TabBarProps {
  /** What the tabs choose between, for assistive technology. */
  label: string;
  items: TabItem[];
  value: string;
  onValueChange: (value: string) => void;
  /** The selected tab's content, rendered as its tab panel (`role="tabpanel"`, labelled by its tab). */
  panel: ReactNode;
  /** Layout classes only. */
  className?: string;
}

export function TabBar({ label, items, value, onValueChange, panel, className }: TabBarProps) {
  return (
    <Tabs.Root value={value} onValueChange={(next) => onValueChange(String(next))} className={cn("flex min-w-0 flex-col gap-4", className)}>
      <TabList label={label} items={items} />
      <Tabs.Panel value={value} data-slot="tab-panel" className={cn("min-w-0 rounded", FOCUS_RING)}>
        {panel}
      </Tabs.Panel>
    </Tabs.Root>
  );
}
