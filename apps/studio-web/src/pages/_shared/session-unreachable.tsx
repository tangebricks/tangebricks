import { useState } from "react";
import { checkSession } from "../../session.ts";
import { ErrorState } from "../../ui/error-state.tsx";

// Story 7.14 review: the session check got no answer (offline, or a 5xx from the server). Studio does not know whether
// anyone is signed in, so it says it couldn't reach the server and offers Retry. It never sends the visitor to sign in
// for this, and it keeps the URL, so a Retry that gets an answer opens the page the visitor asked for.

export function SessionUnreachable() {
  const [retrying, setRetrying] = useState(false);
  return (
    <main data-testid="session-unreachable" className="flex min-h-screen flex-col items-center justify-center bg-surface-0 p-6">
      <ErrorState
        sentence="Studio couldn't reach the server."
        retryLabel="Retry"
        retrying={retrying}
        onRetry={() => {
          setRetrying(true);
          void checkSession().finally(() => setRetrying(false));
        }}
      />
    </main>
  );
}
