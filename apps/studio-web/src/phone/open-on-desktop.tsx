import { DesktopIcon } from "@phosphor-icons/react";
import { useLocation } from "@tanstack/react-router";
import { useId } from "react";
import { PHONE_COPY } from "../copy/phone.ts";

// Story 12.1 (AD-12): a page made for a larger screen, on the phone. It says what the page is and gives the page's own
// link to open on a computer. It has no action: nothing on it changes anything.

/** The full link of the page shown (the router's URL on this page's origin). */
export function usePageLink(): string {
  const href = useLocation({ select: (l) => l.href });
  return typeof document === "undefined" ? href : new URL(href, document.baseURI).toString();
}

export function OpenOnDesktop({ page, title, body }: { page: string; title: string; body: string }) {
  const link = usePageLink();
  const linkId = useId();
  return (
    <section data-testid="phone-open-on-desktop" data-page={page} aria-labelledby={`${linkId}-title`} className="flex min-w-0 flex-col gap-3 px-4 py-6">
      <DesktopIcon size={24} aria-hidden="true" className="text-text-muted" />
      <h1 id={`${linkId}-title`} className="type-h2 text-text-primary">
        {title}
      </h1>
      <p className="type-body text-text-secondary">{body}</p>
      <p id={linkId} className="type-label text-text-secondary">
        {PHONE_COPY.linkLabel}
      </p>
      <p data-testid="phone-open-on-desktop-link" className="min-w-0 rounded elev-sunk px-3 py-2 type-mono break-all text-text-primary select-all">
        {link}
      </p>
    </section>
  );
}
