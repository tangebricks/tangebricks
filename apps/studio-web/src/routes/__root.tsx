import { QueryClientProvider } from "@tanstack/react-query";
import { Outlet, createRootRoute, useLocation } from "@tanstack/react-router";
import { useMemo } from "react";
import { createStudioQueryClient } from "../api.ts";
import { useStudioBootstrap } from "../App.tsx";
import { ConfirmEmail } from "../components/confirm-email.tsx";
import { AcceptTerms } from "../components/terms.tsx";
import { Suspended, useSuspendedOrgsNotice } from "../components/suspended.tsx";
import { CloudflareConnectHost } from "../shell/cloudflare-connect.tsx";
import { NotFoundPage } from "../pages/not-found/index.tsx";
import { nothingLeft } from "../session.ts";
import { useSessionExpiry } from "../shell/session-expiry.ts";
import { useStudioStore } from "../store.ts";

// Client-only root (AD-1): the session check runs once here for every route, and the routes decide what to show.
export const Route = createRootRoute({
  component: StudioRoot,
  notFoundComponent: () => <NotFoundPage />,
});

function StudioRoot() {
  const queryClient = useMemo(() => createStudioQueryClient(), []);
  // `/?benchmark=200` (dev builds only) opens the synthetic 200-node canvas.
  const benchmark = useLocation({ select: (l) => l.pathname === "/" && (l.search as Record<string, unknown>).benchmark === "200" });
  // The component gallery needs no session; checking one there would log a 401.
  const gallery = useLocation({ select: (l) => l.pathname === "/_gallery" });
  useStudioBootstrap({ benchmark, skip: gallery });
  // Story 13.6: a session that ends mid-use sends the person to sign in and back (not the benchmark's fake session).
  useSessionExpiry(queryClient, !benchmark);
  const confirmFirst = useStudioStore((s) => s.user?.confirmEmail === true);
  const suspended = useStudioStore((s) => nothingLeft(s.user, s.orgs));
  const acceptFirst = useStudioStore((s) => s.user?.acceptTerms !== undefined);
  useSuspendedOrgsNotice();
  return (
    <QueryClientProvider client={queryClient}>
      {confirmFirst ? (
        <ConfirmEmail />
      ) : suspended ? (
        <Suspended />
      ) : acceptFirst ? (
        <AcceptTerms />
      ) : (
        <>
          <Outlet />
          {gallery ? null : <CloudflareConnectHost />}
        </>
      )}
    </QueryClientProvider>
  );
}
