import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { createStudioQueryClient } from "./api.ts";
import { AuthScreen } from "./components/AuthScreen.tsx";
import { StudioShell } from "./components/StudioShell.tsx";
import { SessionUnreachable } from "./pages/_shared/session-unreachable.tsx";
import { checkSession } from "./session.ts";
import { useSessionExpiry } from "./shell/session-expiry.ts";
import type { StudioShellProps } from "./components/StudioShell.tsx";
import { useStudioStore } from "./store.ts";
import type { StudioState } from "./store.ts";

// Dev-only test hooks; see the `import.meta.env.DEV` block in useStudioBootstrap.
declare global {
  interface Window {
    __STUDIO_STORE__?: typeof useStudioStore;
    __STUDIO_BOOTSTRAP__?: Partial<StudioState>;
  }
}

export interface StudioBootstrapOptions {
  /** The dev-only synthetic 200-node benchmark (`?benchmark=200` on `/`), read from the route by the caller. */
  benchmark?: boolean;
  /** No session check (the dev-only `/_gallery`, which needs none); it runs once this turns false. */
  skip?: boolean;
}

/**
 * Signs the user in from the existing session and loads their orgs and projects into the store, once on mount; with no
 * session it leaves `user` null. Either way it then sets `authChecked`, so a route knows whether to send the visitor to
 * sign-in; a check that got no answer sets `authUnreachable` instead (session.ts). Which project is open is the route's business (story 7.8): the projects load without changing it.
 */
export function useStudioBootstrap(options: StudioBootstrapOptions = {}) {
  const benchmark = options.benchmark ?? false;
  const skip = options.skip ?? false;
  useEffect(() => {
    if (typeof window === "undefined" || skip) return;
    // Test-only hooks for the e2e suite and the jsdom unit tests. `import.meta.env.DEV` is a literal `false` in a
    // production `vite build`, so this whole block (and the fake benchmark session) is dropped from the bundle.
    if (import.meta.env.DEV) {
      window.__STUDIO_STORE__ = useStudioStore;
      if (window.__STUDIO_BOOTSTRAP__) {
        useStudioStore.getState().resetStore({ authChecked: true, ...window.__STUDIO_BOOTSTRAP__ });
        return;
      }
      if (benchmark) {
        // Story 12.10: loaded on demand, so the canvas (React Flow) stays out of every page that doesn't show it.
        void import("./components/WorkflowCanvasView.tsx").then(({ createSynthetic200NodeBlueprint }) => {
          const synthetic = createSynthetic200NodeBlueprint();
          useStudioStore.getState().resetStore({
            user: { id: "usr_bench", email: "bench@example.com", name: "Benchmark Runner" },
            orgs: [{ id: "org_bench", slug: "bench", name: "Benchmark Org", role: "owner" }],
            activeOrgId: "org_bench",
            projectState: synthetic,
            activeNav: "workflows",
            activeWorkflowId: "wf-200-nodes",
            authChecked: true,
          });
        });
        return;
      }
    }
    if (useStudioStore.getState().user) {
      useStudioStore.getState().setAuthChecked(true);
      return;
    }
    let cancelled = false;
    void checkSession(() => cancelled);
    return () => {
      cancelled = true;
    };
    // Runs once on mount, as the legacy app always did (or once the gallery is left).
  }, [skip]);
}

/** The legacy shell on its own, store-driven (the unit tests render it without a router). */
export function StudioApp(props: StudioShellProps = {}) {
  const queryClient = useMemo(() => createStudioQueryClient(), []);
  const user = useStudioStore((s) => s.user);
  const unreachable = useStudioStore((s) => s.authUnreachable);
  useStudioBootstrap();
  useSessionExpiry(queryClient);

  return (
    <QueryClientProvider client={queryClient}>{user ? <StudioShell {...props} /> : unreachable ? <SessionUnreachable /> : <AuthScreen />}</QueryClientProvider>
  );
}
