import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import type { Ref, RefCallback } from "react";

/** One ref callback that sets every ref given (a component's own ref and its caller's). */
export function useMergedRef<T>(...refs: Array<Ref<T> | undefined>): RefCallback<T> {
  return useCallback((node: T | null) => {
    for (const ref of refs) {
      if (typeof ref === "function") ref(node);
      else if (ref) (ref as { current: T | null }).current = node;
    }
  }, refs);
}

/**
 * Whether an element's text is cut off by its ellipsis (single-line rule: the full text then goes in a tooltip).
 * Re-measured when the element or its text resizes.
 */
export function useTruncated(element: HTMLElement | null, text: unknown): boolean {
  const [truncated, setTruncated] = useState(false);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setTruncated(element.scrollWidth > element.clientWidth + 0.5);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, text]);
  return truncated;
}

/**
 * Where an element's bottom edge is in the viewport (px), or null without an element. Re-measured on every render of
 * the caller (a bar shown above it moves it), when the element resizes (its content wraps onto another line) and when
 * the window resizes.
 */
export function useBottomEdge(element: HTMLElement | null): number | null {
  const [bottom, setBottom] = useState<number | null>(null);
  useLayoutEffect(() => {
    setBottom(element ? element.getBoundingClientRect().bottom : null);
  });
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setBottom(element.getBoundingClientRect().bottom);
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [element]);
  return bottom;
}

const TABBABLE =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable="true"]';

/** The elements Tab reaches inside `root`, in order. */
export function tabbablesIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el.tabIndex >= 0 && !el.closest("[hidden], [inert]") && !el.hasAttribute("disabled"));
}

/**
 * Keeps Tab and Shift+Tab inside `root` while `active`: from the last tab stop Tab wraps to the first, and from the
 * first (or from the root itself) Shift+Tab wraps to the last. A native listener, so keys pressed in a portalled popup
 * of the root (a menu, a tooltip) are not caught here.
 */
export function useFocusTrap(root: HTMLElement | null, active: boolean) {
  useEffect(() => {
    if (!root || !active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const stops = tabbablesIn(root);
      if (stops.length === 0) {
        event.preventDefault();
        root.focus();
        return;
      }
      const first = stops[0]!;
      const last = stops[stops.length - 1]!;
      const current = root.ownerDocument.activeElement;
      if (event.shiftKey && (current === first || current === root)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [root, active]);
}
