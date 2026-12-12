import { Tabs } from "@base-ui/react/tabs";
import type { ReactNode, Ref } from "react";
import { FOCUS_RING, cn } from "./lib/utils.ts";
import { TabList } from "./tabs.tsx";
import type { TabItem } from "./tabs.tsx";

// Page header (component-specs 8): the title in Inter Display, a one-line description for beginners (a page may hide
// it), and right-aligned page actions (at most one primary). Tabs sit under the header when the page has them (TabList,
// in tabs.tsx): the arrow keys move between tabs and choose one, and the selected tab is marked with a platinum line.

export interface PageHeaderProps {
  title: string;
  /** One line telling a newcomer what this page is for. */
  description?: string;
  /** Page actions: ui/ Buttons, at most one primary. */
  actions?: ReactNode;
  /**
   * Tabs under the header; the page holds the value (in the URL's search). With `panel`, the selected tab's content is
   * rendered under the header as the tab panel the tabs control (`role="tabpanel"`, labelled by its tab).
   */
  tabs?: { label: string; items: TabItem[]; value: string; onValueChange: (value: string) => void; panel?: ReactNode };
  /**
   * Story 8.9: a ref to the title, which then takes focus from code (tabindex -1, with the focus ring), so a page can
   * move focus to it when its content is replaced.
   */
  titleRef?: Ref<HTMLHeadingElement>;
  /** Layout classes only. */
  className?: string;
}

export function PageHeader({ title, description, actions, tabs, titleRef, className }: PageHeaderProps) {
  const list = tabs ? <TabList label={tabs.label} items={tabs.items} /> : null;
  const withPanel = tabs !== undefined && tabs.panel !== undefined;
  const header = (
    <header data-slot="page-header" className={cn("flex min-w-0 flex-col gap-4", className)}>
      <div className="flex min-w-0 items-start justify-between gap-6">
        <div className="flex min-w-0 flex-col gap-1">
          <h1
            ref={titleRef}
            tabIndex={titleRef ? -1 : undefined}
            className={cn("type-h1 text-text-primary", titleRef && "rounded-xs outline-hidden focus-visible:focus-ring")}
          >
            {title}
          </h1>
          {description ? <p className="type-body text-text-secondary">{description}</p> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </div>
      {tabs && !withPanel ? (
        <Tabs.Root value={tabs.value} onValueChange={(value) => tabs.onValueChange(String(value))}>
          {list}
        </Tabs.Root>
      ) : (
        list
      )}
    </header>
  );
  if (!tabs || !withPanel) return header;
  return (
    <Tabs.Root value={tabs.value} onValueChange={(value) => tabs.onValueChange(String(value))} className="flex min-w-0 flex-col gap-6">
      {header}
      <Tabs.Panel value={tabs.value} data-slot="page-tab-panel" className={cn("min-w-0 rounded", FOCUS_RING)}>
        {tabs.panel}
      </Tabs.Panel>
    </Tabs.Root>
  );
}
