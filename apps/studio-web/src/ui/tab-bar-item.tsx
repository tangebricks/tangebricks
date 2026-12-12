import type { Icon } from "@phosphor-icons/react";
import { createLink } from "@tanstack/react-router";
import type { ComponentPropsWithRef } from "react";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Tab bar item (story 12.1; EXPERIENCE.md Responsive & Platform): one link of the phone's bottom tab bar. A 24px Phosphor
// icon over its label, the whole item a 56px-tall target. The current item is the e2 elevation with primary text, as the
// current nav item is (DESIGN.md: active nav); the others are secondary text that brighten on hover. It navigates
// through TanStack Router (AD-1), typed like its <Link>. Which item is current is the caller's call (`current`).

export interface TabBarItemProps extends Omit<ComponentPropsWithRef<"a">, "children"> {
  icon: Icon;
  label: string;
  /** This item's page is the one shown: `aria-current="page"` and the e2 elevation. */
  current?: boolean;
}

function TabBarAnchor({ icon: ItemIcon, label, current = false, className, ref, ...props }: TabBarItemProps) {
  // The router marks a link whose URL matches as active; this item's own `current` overrides that `aria-current`.
  return (
    <a
      ref={ref}
      {...props}
      aria-current={current ? "page" : undefined}
      data-current={current ? "true" : undefined}
      className={cn(
        "flex h-row-height-two-line min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded type-caption",
        current ? "text-text-primary elev-2" : "text-text-secondary hover:bg-surface-2 hover:text-text-primary",
        HOVER_MOTION,
        FOCUS_RING,
        className,
      )}
    >
      <ItemIcon size={24} weight={current ? "fill" : "regular"} aria-hidden="true" className="shrink-0" />
      <span className="max-w-full truncate">{label}</span>
    </a>
  );
}

/** A tab bar link to a page inside Studio: takes `to`, `params` and `search` like TanStack Router's `<Link>`. */
export const TabBarItem = createLink(TabBarAnchor);
