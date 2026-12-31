import { useCallback, useLayoutEffect, useRef } from "react";
import { tabbablesIn } from "./hooks.ts";

// Story 13.6 (audit P2-25): focus goes back to what opened a dialog or sheet, however it closes, and never falls to
// <body>. Many of Studio's dialogs and sheets open from state, often from a menu item that is gone by the time they
// close, and many are unmounted by their page on close ({confirm ? <ConfirmDialog open /> : null}). Here a dialog or
// sheet remembers its opener when it opens: the focused element, or, when focus is inside a popup (a row's menu), the
// last element focused outside every popup (the menu's trigger). Closing hands the opener to Base UI's `finalFocus`.
// When focus still ends on <body> (the dialog was unmounted, or its action removed the opener: Remove deletes the row
// and its menu), the opener gets it back, or, when it is gone, the first tab stop in its nearest ancestor still on the
// page (the table the row was in).

/** Popups whose own elements are never an opener to return to: their trigger is. */
const LAYER = [
  '[data-slot="menu"]',
  '[data-slot="popover"]',
  '[data-slot="dialog"]',
  '[data-slot="sheet"]',
  '[data-slot="command-palette"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
].join(",");

let lastOutside: HTMLElement | null = null;

function outsideLayers(element: Element | null, doc: Document): element is HTMLElement {
  return element instanceof HTMLElement && element !== doc.body && element.closest(LAYER) === null;
}

// Installed once, when the module loads: the opener of a dialog mounted from state was focused before the dialog existed.
if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target as Element | null;
      if (outsideLayers(target, document)) lastOutside = target;
    },
    true,
  );
}

/** What opened the layer that is opening now: the focused element, or the last one focused outside every popup. */
function openerOf(doc: Document): HTMLElement | null {
  const active = doc.activeElement;
  if (outsideLayers(active, doc)) return active;
  return lastOutside?.isConnected ? lastOutside : null;
}

/** The opener's ancestors, nearest first, up to (not including) <body>. */
function ancestorsOf(element: HTMLElement | null): HTMLElement[] {
  const trail: HTMLElement[] = [];
  for (let node = element?.parentElement ?? null; node && node !== node.ownerDocument.body; node = node.parentElement) trail.push(node);
  return trail;
}

/** Where focus goes back to: the opener while attached, else the first tab stop in its nearest ancestor still attached. */
function returnTarget(opener: HTMLElement | null, trail: HTMLElement[]): HTMLElement | null {
  if (opener?.isConnected) return opener;
  for (const ancestor of trail) {
    if (!ancestor.isConnected) continue;
    const first = tabbablesIn(ancestor)[0];
    if (first) return first;
  }
  return null;
}

/** How long after a close the opener is watched: long enough for the closing action's request to answer. */
const WATCH_MS = 10_000;

/**
 * The closing action can remove the opener after focus is back on it (Remove deletes the row once the server agrees):
 * until focus moves elsewhere or WATCH_MS passes, the opener's removal calls `restore`.
 */
function watchRemoval(doc: Document, opener: HTMLElement, restore: () => void): void {
  const observer = new MutationObserver(() => {
    if (opener.isConnected) return;
    stop();
    restore();
  });
  const onFocusIn = (event: FocusEvent) => {
    if (event.target !== opener) stop();
  };
  const timer = setTimeout(stop, WATCH_MS);
  function stop() {
    observer.disconnect();
    doc.removeEventListener("focusin", onFocusIn, true);
    clearTimeout(timer);
  }
  observer.observe(doc.body, { childList: true, subtree: true });
  doc.addEventListener("focusin", onFocusIn, true);
}

/**
 * For a Dialog or Sheet: remembers the opener while `open`, and returns the `finalFocus` to give Base UI (the opener
 * while it is still attached; Base UI's default otherwise). When the layer has closed or unmounted and focus is on
 * <body>, focus goes back to the opener, or near where it was.
 */
export function useReturnFocus(open: boolean): () => HTMLElement | true {
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open || typeof document === "undefined") return;
    const from = openerOf(document);
    opener.current = from;
    const trail = ancestorsOf(from);
    return () => {
      const doc = from?.ownerDocument ?? document;
      const restore = () => {
        const active = doc.activeElement;
        if (active !== null && active !== doc.body && active.isConnected) return;
        returnTarget(from, trail)?.focus({ preventScroll: true });
      };
      setTimeout(restore, 0);
      if (from) watchRemoval(doc, from, restore);
    };
  }, [open]);
  return useCallback(() => {
    const target = opener.current;
    return target?.isConnected ? target : true;
  }, []);
}

/**
 * Focuses `target` in an open sheet or dialog whose focused element just went (story 14.15). Base UI then puts the focus on
 * the sheet itself, and once more in the next frame, which can come after this call. So this looks again after that frame,
 * and moves the focus only when it is on something around `target`: somebody who moved on keeps their place.
 */
export function focusInLayer(target: HTMLElement | null | undefined): void {
  if (!target) return;
  target.focus();
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      const active = target.ownerDocument.activeElement;
      if (target.isConnected && active !== target && (active === null || active.contains(target))) target.focus();
    }),
  );
}
