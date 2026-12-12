import type { Icon } from "@phosphor-icons/react";
import { createLink } from "@tanstack/react-router";
import type { ComponentPropsWithRef } from "react";
import { CountBadge, formatCount, formatUnknownCount } from "./count-badge.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Tooltip } from "./tooltip.tsx";

// Nav item (component-specs 6; DESIGN.md components: nav-item): one link of the sidebar. A 20px Phosphor icon, the label
// and an optional count, 32px tall with the control radius. The current item is the e2 elevation (DESIGN.md: active
// nav) with primary text (no coloured left border); the others are secondary text that brighten on hover. Collapsed,
// it is the icon alone: the label stays the link's accessible name, a tooltip shows it on hover and on keyboard focus,
// and the count becomes a platinum dot whose number is read with the name. It navigates through TanStack Router (AD-1), typed like its <Link>.
//
// Which item is current is the caller's call (`current`), not the router's: an item that stands in for a page it does
// not have yet links to another item's page, and must not light up there.

export interface NavItemProps extends Omit<ComponentPropsWithRef<"a">, "children"> {
  icon: Icon;
  label: string;
  /** This item's own page is the one shown: `aria-current="page"` and the e2 elevation. */
  current?: boolean;
  /** A count after the label (a platinum badge, "99+" above 99); zero shows nothing. */
  count?: number;
  /** What the count counts, read after the number ("to review"). */
  countLabel?: string;
  /** Part of the count could not be read: the badge shows "<count>+" (or "?") and says some could not load. */
  countUnknown?: boolean;
  /** Icons only: the label in a tooltip, the count as a dot. */
  collapsed?: boolean;
}

/** Said after a partly unknown count. */
const COUNT_UNKNOWN = "some couldn't load";

function NavAnchor({
  icon: ItemIcon,
  label,
  current = false,
  count = 0,
  countLabel,
  countUnknown = false,
  collapsed = false,
  className,
  ref,
  ...props
}: NavItemProps) {
  // The router marks a link whose URL matches as active; this item says itself whether it is current.
  const { "aria-current": _routerCurrent, ...anchorProps } = props as typeof props & { "data-status"?: string };
  delete (anchorProps as { "data-status"?: string })["data-status"];
  const counted = Math.max(0, Math.floor(count)) > 0 || countUnknown;
  const badgeLabel = countUnknown ? `${countLabel ? `${countLabel}, ` : ""}${COUNT_UNKNOWN}` : countLabel;
  const countText = counted ? `${countUnknown ? formatUnknownCount(count) : formatCount(count)}${badgeLabel ? ` ${badgeLabel}` : ""}` : "";
  const link = (
    <a
      ref={ref}
      {...anchorProps}
      aria-current={current ? "page" : undefined}
      data-current={current ? "true" : undefined}
      className={cn(
        "relative flex h-control-height min-w-0 items-center gap-2.5 rounded px-2.5 type-label",
        current ? "text-text-primary elev-2" : "text-text-secondary hover:bg-surface-2 hover:text-text-primary",
        collapsed && "justify-center px-0",
        HOVER_MOTION,
        FOCUS_RING,
        className,
      )}
    >
      <ItemIcon size={20} aria-hidden="true" className="shrink-0" />
      {collapsed ? (
        <>
          <span className="sr-only">{label}</span>
          {counted ? (
            <>
              <span data-slot="nav-count-dot" aria-hidden="true" className="absolute top-1 right-2.5 size-2 rounded-full platinum" />
              <span className="sr-only">, {countText}</span>
            </>
          ) : null}
        </>
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <CountBadge count={count} label={badgeLabel} unknown={countUnknown} />
        </>
      )}
    </a>
  );
  if (!collapsed) return link;
  return (
    <Tooltip content={counted ? `${label}, ${countText}` : label} side="right">
      {link}
    </Tooltip>
  );
}

/** A sidebar link to a page inside Studio: takes `to`, `params` and `search` like TanStack Router's `<Link>`. */
export const NavItem = createLink(NavAnchor);
