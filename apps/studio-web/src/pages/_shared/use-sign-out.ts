import { QueryClientContext } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useCallback, useContext } from "react";
import { signOutEverywhere } from "../../shell/sign-out.ts";
import { toast } from "../../ui/toast.tsx";

/**
 * Story 12.1: Sign out for a frame other than the desktop shell (the phone frame), as the shell's account menu does it
 * (story 7.14): end the server session, wipe every client trace and replace the page with /sign-in; when the server did
 * not end it, a toast says so, with Retry. `onSignedOut` clears what the frame itself keeps.
 */
export function useSignOut(onSignedOut?: () => void): () => void {
  const queryClient = useContext(QueryClientContext) ?? null;
  const router = useRouter();
  const signOut = useCallback((): void => {
    void signOutEverywhere({
      queryClient,
      toSignIn: async () => {
        onSignedOut?.();
        await router.navigate({ to: "/sign-in", search: {}, replace: true });
        return true;
      },
      onFailed: () =>
        toast("Couldn't sign out", {
          description: "You're still signed in. Check your connection and try again.",
          tone: "error",
          retry: signOut,
        }),
    });
  }, [queryClient, router, onSignedOut]);
  return signOut;
}
