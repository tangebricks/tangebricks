import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useState } from "react";
import { startGitHubSignIn } from "../api.ts";
import { AuthScreen } from "../components/AuthScreen.tsx";
import { ACCOUNT_COPY } from "../copy/account.ts";
import { SESSION_COPY } from "../copy/session.ts";
import { signInSearchSchema } from "../navigation.ts";
import { SessionUnreachable } from "../pages/_shared/session-unreachable.tsx";
import { sessionExpired } from "../shell/session-expiry.ts";
import { finishSignOut } from "../shell/sign-out.ts";
import { useStudioStore } from "../store.ts";
import { Callout } from "../ui/callout.tsx";

// `/sign-in` (AD-2). A signed-out deep link lands here with `?redirect=<that link>` and goes back to it once signed in.
export const Route = createFileRoute("/sign-in")({
  validateSearch: signInSearchSchema,
  component: SignInRoute,
});

function SignInRoute() {
  const { redirect, error, why } = Route.useSearch();
  // Kept here and taken off the address, so a reload does not show it again.
  const [providerError] = useState(error);
  const router = useRouter();
  const user = useStudioStore((s) => s.user);
  const authChecked = useStudioStore((s) => s.authChecked);
  const unreachable = useStudioStore((s) => s.authUnreachable);

  // A sign-out from the account menu ends here: a signed-out visitor is again sent here with the URL they asked for.
  useLayoutEffect(() => {
    if (!user) finishSignOut();
  }, [user]);

  useLayoutEffect(() => {
    if (user) void router.navigate({ href: redirect ?? "/", replace: true });
  }, [user, redirect, router]);

  useEffect(() => {
    if (error && !user) void router.navigate({ to: "/sign-in", search: { redirect, why }, replace: true });
  }, [error, user, redirect, why, router]);

  const onGitHub = async () => {
    await router.navigate({ href: await startGitHubSignIn(router.origin, redirect, why) });
  };

  if (!authChecked || user) return null;
  // The session check got no answer: whether someone is signed in is not known, so no sign-in form yet.
  if (unreachable) return <SessionUnreachable />;
  return (
    <>
      {why ? (
        <SignInNote title={ACCOUNT_COPY.signIn[why === "download" ? "downloadTitle" : "deleteTitle"]} body={ACCOUNT_COPY.signIn[why]} />
      ) : sessionExpired() ? (
        <SignInNote title={SESSION_COPY.endedTitle} body={SESSION_COPY.endedBody} />
      ) : null}
      <AuthScreen onGitHub={onGitHub} providerError={providerError} />
    </>
  );
}

/** Story 13.6: why the sign-in form is showing, when the session ended mid-use or must be new; at the top of the page. */
function SignInNote({ title, body }: { title: string; body: string }) {
  return (
    <div role="status" data-testid="session-ended" className="fixed inset-x-0 top-4 z-10 flex justify-center px-4">
      <div className="w-full max-w-md rounded-md elev-3">
        <Callout variant="info" title={title}>
          {body}
        </Callout>
      </div>
    </div>
  );
}
