import { useLocation, useRouter } from "@tanstack/react-router";
import { useState, useSyncExternalStore } from "react";
import { breakpointPx } from "../ui/lib/utils.ts";

// Story 12.1 (AD-12): below the `phone` breakpoint (tokens.json, 1024px; DESIGN.md Layout breakpoints) a project URL
// renders the phone frame instead of the desktop shell, over the same routes.
//
// Review of #230 (H1): the frame is chosen at load and on each navigation, never while a page is mounted, so narrowing
// a desktop window keeps the page (and any unsaved edit) until the next navigation, where the leave guard asks first.
// A person can choose the desktop view on a narrow window ("Use desktop view"), kept for the session in sessionStorage,
// and go back with "Phone view" (in the desktop sidebar's footer).

const PHONE_QUERY = `(max-width: ${breakpointPx("phone") - 0.02}px)`;
const DESKTOP_CHOICE_KEY = "studio.desktopView";

function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const mql = window.matchMedia(PHONE_QUERY);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}

function isNarrow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(PHONE_QUERY).matches;
}

/** True while the window is narrower than the `phone` breakpoint (1024px), live. */
export function useNarrowWindow(): boolean {
  return useSyncExternalStore(subscribe, isNarrow, () => false);
}

/** The person chose the desktop view on a narrow window, this session. */
function desktopChosen(): boolean {
  try {
    return globalThis.sessionStorage?.getItem(DESKTOP_CHOICE_KEY) === "1";
  } catch {
    return false;
  }
}

function chooseDesktop(chosen: boolean): void {
  try {
    if (chosen) globalThis.sessionStorage?.setItem(DESKTOP_CHOICE_KEY, "1");
    else globalThis.sessionStorage?.removeItem(DESKTOP_CHOICE_KEY);
  } catch {
    // Storage refused (private mode): the choice lasts until the next navigation.
  }
}

const phoneWanted = (): boolean => isNarrow() && !desktopChosen();

export interface FrameMode {
  /** Render the phone frame. */
  phone: boolean;
  /** "Use desktop view": the desktop shell now, and for the rest of the session. */
  chooseDesktopView: () => void;
  /**
   * "Phone view": forgets the desktop choice. With `target` (a page's path, the project's Overview) it navigates there,
   * a guarded page change, and the phone frame opens on arrival; without one (an org page, no editors) it switches now.
   */
  choosePhoneView: (target?: string) => void;
}

/**
 * Which frame to render: the phone frame below 1024px unless the person chose the desktop view this session (the
 * session's choice always wins). Decided at mount and again when the pathname changes, the one kind of navigation the
 * pages' leave guard asks about. A search-only change (a filter, a tab, a drawer) or a back or forward within the same
 * path keeps the frame, so a narrowed window never swaps out a page with unsaved edits (review of #230, H1).
 */
export function useFrameMode(): FrameMode {
  const pathname = useLocation({ select: (l) => l.pathname });
  const router = useRouter();
  const [decided, setDecided] = useState(() => ({ pathname, phone: phoneWanted() }));
  let phone = decided.phone;
  if (decided.pathname !== pathname) {
    // A page change: the window and the session's choice decide again (derived state, so there is no flash).
    phone = phoneWanted();
    setDecided({ pathname, phone });
  }
  return {
    phone,
    chooseDesktopView: () => {
      chooseDesktop(true);
      setDecided({ pathname, phone: false });
    },
    choosePhoneView: (target) => {
      chooseDesktop(false);
      if (target && target !== pathname) void router.navigate({ href: target });
      else setDecided({ pathname, phone: phoneWanted() });
    },
  };
}
