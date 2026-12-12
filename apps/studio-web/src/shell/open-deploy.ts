import { useEffect, useRef } from "react";

// Story 8.8: the event Overview's next action sends to open today's deploy entry point, the top bar's Deploy (the
// deploy plan with a Cloudflare account connected, otherwise the choice of a free sandbox or connecting an account).
// Story 11.3: the Deploys cards send it too, and it opens the deploy plan sheet (the Sandbox card's on the sandbox).
// The shell listens with `useOpenDeployListener` and checks the role again there (AD-13). Review fix 8: the event names
// its project, and a shell showing another project ignores it. Review fix 5: "Deploy n changes" names the environment it
// counts against, which the deploy plan opens on.
export const OPEN_DEPLOY_EVENT = "studio:open-deploy";

export interface OpenDeployDetail {
  project: string;
  /** The environment the deploy plan opens on; the plan's own default (Preview) when absent. Story 11.3: or the sandbox. */
  envName?: "preview" | "production" | "sandbox";
  /** Story 11.4: the section the deploy plan sheet opens at (its Upgrades, scrolled to and focused once loaded). */
  section?: "upgrades";
  /**
   * Story 11.23: where focus goes when the sheet closes, asked then: Deploys' Review, or its environment's Upgrades once a
   * deploy has applied every upgrade and the Review is gone.
   */
  returnFocus?: () => HTMLElement | null;
}

export function openDeploy(detail: OpenDeployDetail): void {
  window.dispatchEvent(new CustomEvent<OpenDeployDetail>(OPEN_DEPLOY_EVENT, { detail }));
}

/** Calls `onOpen` for each open-deploy event of `project` (the latest `onOpen`; events for another project are ignored). */
export function useOpenDeployListener(project: string, onOpen: (detail: OpenDeployDetail) => void): void {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<OpenDeployDetail | undefined>).detail;
      if (!detail || detail.project !== project) return;
      onOpenRef.current(detail);
    };
    window.addEventListener(OPEN_DEPLOY_EVENT, listener);
    return () => window.removeEventListener(OPEN_DEPLOY_EVENT, listener);
  }, [project]);
}
