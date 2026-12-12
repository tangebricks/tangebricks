import { PHONE_COPY } from "../copy/phone.ts";
import { TabBarItem } from "../ui/tab-bar-item.tsx";
import { PHONE_TABS } from "./routes.ts";
import type { PhoneTabId } from "./routes.ts";

// Story 12.1: the phone's bottom tab bar (EXPERIENCE.md Responsive & Platform): Overview, Inbox, History and Deploys,
// the current one marked, over the safe area at the bottom of a phone screen.

export function PhoneTabBar({ project, current, label = PHONE_COPY.tabsLabel }: { project: string; current: PhoneTabId | null; label?: string }) {
  return (
    <nav aria-label={label} data-testid="phone-tab-bar" className="shrink-0 border-t border-border-1 bg-surface-0 px-2 pt-1 pb-safe-bottom">
      <ul className="flex items-stretch gap-1 pb-1">
        {PHONE_TABS.map((tab) => (
          <li key={tab.id} className="flex min-w-0 flex-1">
            <TabBarItem to={tab.to} params={{ project }} icon={tab.icon} label={tab.label} current={current === tab.id} data-testid={`phone-tab-${tab.id}`} />
          </li>
        ))}
      </ul>
    </nav>
  );
}
