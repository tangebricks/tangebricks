import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { createLink } from "@tanstack/react-router";
import type { ComponentPropsWithRef } from "react";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Link (component-specs 2): inline text with an underline on hover. Use it for navigation, never for actions (that is
// Button). An internal link goes through TanStack Router (AD-1), typed like its <Link>. A link that leaves Studio shows
// an external icon, opens a new tab and sets rel="noopener noreferrer". "View all" links take no arrow glyph.

const LINK_CLASS = cn(
  "rounded-xs text-text-primary underline-offset-4 decoration-border-4 hover:underline aria-disabled:pointer-events-none aria-disabled:opacity-50",
  HOVER_MOTION,
  FOCUS_RING,
);

function Anchor({ className, ref, ...props }: ComponentPropsWithRef<"a">) {
  return <a ref={ref} {...props} className={cn(LINK_CLASS, className)} />;
}

/** A link to a page inside Studio: takes `to`, `params` and `search` like TanStack Router's `<Link>`. */
export const Link = createLink(Anchor);

export interface ExternalLinkProps extends Omit<ComponentPropsWithRef<"a">, "target" | "rel" | "href"> {
  /** An absolute http(s) URL outside Studio. */
  href: string;
}

/** A link that leaves Studio: a new tab, rel="noopener noreferrer", an external icon, and the new tab said aloud. */
export function ExternalLink({ href, className, children, ...props }: ExternalLinkProps) {
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer" className={cn(LINK_CLASS, "inline-flex items-baseline gap-1", className)}>
      {children}
      <ArrowSquareOutIcon size={14} aria-hidden="true" className="shrink-0 self-center text-text-muted" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}
