import { useLayoutEffect } from "react";

// Story 13.5 (audit P1-14): while the phone frame is shown, <html data-touch> is set, and styles.css gives every tap
// target (in the frame, and in its menus and pop-ups, which are portalled to <body>) the 44px touch-target minimum. The
// desktop shell keeps its 32px controls.

/** Marks the document as a touch layout while the calling component is mounted. */
export function useTouchTargets(): void {
  useLayoutEffect(() => {
    const root = typeof document === "undefined" ? null : document.documentElement;
    if (!root) return;
    root.dataset.touch = "";
    return () => {
      delete root.dataset.touch;
    };
  }, []);
}
