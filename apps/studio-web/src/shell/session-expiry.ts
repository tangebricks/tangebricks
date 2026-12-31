import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { fetchAuthMe, setUnauthorizedListener } from "../api.ts";
import { nothingLeft } from "../session.ts";
import { useStudioStore } from "../store.ts";
import { dismissToast } from "../ui/toast.tsx";

// Story 13.6 (audit P1-18): a session that ends mid-use. A 401 from any route outside `/api/auth/` asks the server
// once more who is signed in; only when `/api/auth/me` also says signed out does the session end here: the old session's
// toasts and cached answers go, and the store signs out. The route guard (RequireUser) then sends the person to
// `/sign-in?redirect=<where they were>`, and signing in brings them back. A 401 that `/api/auth/me` does not confirm (it
// says signed in, or gets no answer) changes nothing, so a route that keeps refusing can never loop through sign-in;
// its error shows where it happened. Unlike a sign-out the person chose, the sidebar's places and per-project storage
// stay: the same person usually signs straight back in.

let checking: Promise<void> | null = null;
let queryClient: QueryClient | null = null;
let expired = false;

// The note on the sign-in page lasts until someone signs in again.
useStudioStore.subscribe((state) => {
  if (state.user && expired) expired = false;
});

/** True from the moment the session ended (not a chosen sign-out) until the next sign-in: the sign-in page says why. */
export function sessionExpired(): boolean {
  return expired;
}

/** The session ended because the account is deleted: the sign-in page must not offer to go back (deleted.ts). */
export function forgetSessionExpiry(): void {
  expired = false;
}

/**
 * A route answered 401. Checks the session (one check at a time; concurrent 401s share it) and ends it here when the
 * server confirms it is gone. Resolves once the check is done.
 */
function noteUnauthorized(): Promise<void> {
  if (checking) return checking;
  const epoch = useStudioStore.getState().sessionEpoch;
  if (!useStudioStore.getState().user) return Promise.resolve();
  checking = (async () => {
    const me = await fetchAuthMe();
    const state = useStudioStore.getState();
    // Story 16.7: suspended while Studio was open. The page about it takes over; nothing they had open stays in the cache.
    if (me.status === "signed-in" && nothingLeft(me.user, me.orgs) && state.user && state.sessionEpoch === epoch) {
      queryClient?.clear();
      state.setAuth(me.user, [], null);
    }
    if (me.status !== "signed-out") return;
    // Someone signed out or in meanwhile: that answer wins.
    if (!state.user || state.sessionEpoch !== epoch) return;
    expired = true;
    dismissToast();
    if (queryClient) {
      void queryClient.cancelQueries();
      queryClient.clear();
    }
    state.signOut();
  })().finally(() => {
    checking = null;
  });
  return checking;
}

/**
 * Listens for 401s while mounted; `client` is the cache cleared when the session ends. Render it once, at the root.
 * `enabled: false` (the dev-only benchmark, whose fake session the server never knew) listens for nothing.
 */
export function useSessionExpiry(client: QueryClient, enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    queryClient = client;
    setUnauthorizedListener(() => void noteUnauthorized());
    return () => {
      if (queryClient === client) queryClient = null;
      setUnauthorizedListener(null);
    };
  }, [client, enabled]);
}
