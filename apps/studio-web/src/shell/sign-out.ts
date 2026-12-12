import type { QueryClient } from "@tanstack/react-query";
import { signOutSession } from "../api.ts";
import { releasePushOnSignOut } from "../notifications/push-subscribe.ts";
import { useStudioStore } from "../store.ts";
import { dismissToast } from "../ui/toast.tsx";
import { forgetPlaces } from "./sidebar-memory.ts";

// Story 7.14: signing out ends the session on the server first. Only once the server has said yes is every client
// trace wiped: the store (back to its signed-out base state), the react-query cache, the sidebar's remembered places,
// the browser storage Studio keeps per project, and, through the store, the live project WebSocket (useLiveProjectSync
// closes it when the user goes). Then the sign-in page, with a replace and no redirect. When the server call fails,
// nothing is wiped: the user is still signed in, and the caller says so. The palette's recent items live in the shell,
// which clears its own (and unmounts with the signed-in pages).

/** Browser storage keys Studio writes per user or project: the review's chosen ops, the data browser's environment and workspace. */
const SESSION_STORAGE_PREFIXES = ["studio:"];
const LOCAL_STORAGE_PREFIXES = ["px_studio_data_browser_"];

let signingOut = false;

// The flag never outlives the sign-out: the next sign-in clears it too, whichever page it happens on.
useStudioStore.subscribe((state) => {
  if (state.user && signingOut) signingOut = false;
});

/**
 * True from the moment a signed-in user's state is wiped until the sign-in page shows: the signed-out redirect then
 * goes to `/sign-in` with no `?redirect=` (the user chose to leave; coming back means a fresh start).
 */
export function isSigningOut(): boolean {
  return signingOut;
}

/** The sign-in page has shown: from now on a signed-out visitor is sent there with the URL they asked for. */
export function finishSignOut(): void {
  signingOut = false;
}

function clearStorage(storage: Storage | undefined, prefixes: string[]): void {
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && prefixes.some((prefix) => key.startsWith(prefix))) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage the browser refuses to read holds nothing of ours.
  }
}

/**
 * Wipes every client trace of the signed-in user. Call it only after the server has ended the session. The store's
 * reset also moves its session epoch on, so an answer still in flight for the old session is dropped when it lands.
 */
export function wipeClientState(queryClient: QueryClient | null): void {
  signingOut = true;
  // The old session's toasts ("Saved revision r12") go with it.
  dismissToast();
  if (queryClient) {
    void queryClient.cancelQueries();
    queryClient.clear();
  }
  forgetPlaces();
  clearStorage(globalThis.sessionStorage, SESSION_STORAGE_PREFIXES);
  clearStorage(globalThis.localStorage, LOCAL_STORAGE_PREFIXES);
  useStudioStore.getState().signOut();
}

export interface SignOutOptions {
  queryClient: QueryClient | null;
  /**
   * Goes to `/sign-in`, replacing the current entry. Resolves `false` when there is no router to do it (the legacy
   * store-driven shell): no sign-in page will show to end the sign-out, so it ends here.
   */
  toSignIn: () => boolean | Promise<boolean>;
  /** Called once per sign-out request that the server did not confirm (a second click shares the request, not this). */
  onFailed?: (error: string) => void;
  /** Ends the server session; throws when it did not. Defaults to Better Auth's sign-out. */
  request?: () => Promise<void>;
}

let inFlight: Promise<{ ok: true } | { ok: false; error: string }> | null = null;

/**
 * Signs out: the server first, then the client wipe and the sign-in page. A second call while one runs shares it.
 * Resolves `{ ok: false }` (and changes nothing) when the server did not end the session.
 */
export function signOutEverywhere({
  queryClient,
  toSignIn,
  onFailed,
  request = signOutSession,
}: SignOutOptions): Promise<{ ok: true } | { ok: false; error: string }> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      // Story 12.6: push goes off on this device first, while the session can still delete its rows (never throws).
      const releasing = releasePushOnSignOut();
      if (releasing) await releasing;
      await request();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onFailed?.(message);
      return { ok: false as const, error: message };
    }
    wipeClientState(queryClient);
    const navigated = await Promise.resolve()
      .then(toSignIn)
      .catch(() => false);
    if (!navigated) finishSignOut();
    return { ok: true as const };
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}
