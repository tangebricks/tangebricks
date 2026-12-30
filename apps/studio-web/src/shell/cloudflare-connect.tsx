import { useLocation, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { CLOUDFLARE_SIGN_IN_COPY } from "../copy/cloudflare-sign-in.ts";
import {
  closeCloudflareConnect,
  connectCloudflareHere,
  endUnfinishedCloudflareSignIn,
  forgetCloudflareSignIn,
  resumeCloudflareSignIn,
  useCloudflareConnect,
} from "../data/cloudflare-sign-in.ts";
import type { UnfinishedCloudflareSignIn } from "../data/cloudflare-sign-in.ts";
import { CloudflareAuthorizationsLink } from "../pages/connections/access-left.tsx";
import { ChooseCloudflareAccountSheet } from "../pages/connections/choose-cloudflare-account.tsx";
import { ConnectCloudflareSheet } from "../pages/connections/connect-cloudflare-sheet.tsx";
import { EnvironmentRepairDialog } from "../pages/connections/environment-repair.tsx";
import { useStudioStore } from "../store.ts";
import { toast } from "../ui/toast.tsx";

// Story 16.6: the connect sheets that open over whatever page the person is on: the choice of the account and the reason a
// sign-in failed, when Cloudflare sends them back, and "Connect again" after a deploy, a rollback or a drift check found
// that the access ended. It is in the root, so no page change of the return itself unmounts it. Going to another page
// closes it and ends an unfinished sign-in; a reload does not.

export function CloudflareConnectHost() {
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const signedIn = userId !== null;
  const view = useCloudflareConnect((s) => (s.userId === userId ? s.view : null));
  const accessLeft = useCloudflareConnect((s) => s.accessLeft);
  const activeProject = useStudioStore((s) => s.activeProjectId);
  const activeOrg = useStudioStore((s) => s.activeOrgId);
  const pathname = useLocation({ select: (l) => l.pathname });
  const router = useRouter();
  const [repair, setRepair] = useState<string | null>(null);
  /** The page the sheet belongs to: the first one shown with it, "/" being only the way there. */
  const home = useRef<string | null>(null);
  /** The sign-in as Studio's API knows it: the page may be on another organization or project. */
  const found = useRef<UnfinishedCloudflareSignIn | null>(null);
  const connected = useRef(false);

  const unfinished = view?.kind === "choose" ? view.tokenRef : null;
  useEffect(() => {
    connected.current = false;
    found.current = null;
  }, [unfinished]);

  useEffect(() => {
    if (signedIn) resumeCloudflareSignIn();
  }, [signedIn, userId]);

  useEffect(() => {
    // Under an open sheet a toast can't be reached: the connect sheet says it itself.
    if (!accessLeft || view) return;
    useCloudflareConnect.setState({ accessLeft: false });
    toast(CLOUDFLARE_SIGN_IN_COPY.leftTitle, {
      description: CLOUDFLARE_SIGN_IN_COPY.leftAfterReturn,
      tone: "error",
      testId: "cf-access-left-toast",
      action: () => <CloudflareAuthorizationsLink short />,
    });
  }, [accessLeft, view]);

  const end = () => {
    if (unfinished && !connected.current) void endUnfinishedCloudflareSignIn(found.current?.orgId ?? view?.orgId ?? activeOrg, unfinished);
    closeCloudflareConnect(unfinished);
  };
  const endNow = useRef(end);
  endNow.current = end;

  useEffect(() => {
    if (!view) {
      home.current = null;
      return;
    }
    if (pathname === "/" || pathname === "/sign-in") return;
    if (home.current === null) home.current = pathname;
    else if (home.current !== pathname) endNow.current();
  }, [view, pathname]);

  // A sheet that opened by itself after Cloudflare's return has no button to give focus back to: the page's title gets it.
  const open = view !== null;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) {
      requestAnimationFrame(() => {
        const title = document.querySelector<HTMLElement>("main h1, main h2");
        if (!title || (document.activeElement !== null && document.activeElement !== document.body)) return;
        title.tabIndex = -1;
        title.focus({ preventScroll: true });
      });
    }
    wasOpen.current = open;
  }, [open]);

  if (!signedIn) return null;
  if (!view) return repair !== null ? <EnvironmentRepairDialog projectId={repair} onClose={() => setRepair(null)} /> : null;

  const projectId = view.projectId ?? activeProject;
  const orgId = view.orgId ?? activeOrg;
  const openRepair = () => {
    const project = found.current?.projectId ?? projectId;
    end();
    setRepair(project);
  };

  if (view.kind === "connect") {
    return (
      <ConnectCloudflareSheet
        key={JSON.stringify(view)}
        projectId={projectId}
        orgId={orgId}
        replacing={view.replacing}
        {...(view.failure ? { returned: view.failure } : {})}
        accessLeft={accessLeft}
        onClose={() => closeCloudflareConnect()}
        onRepair={() => setRepair(projectId)}
      />
    );
  }

  const onFound = (signIn: UnfinishedCloudflareSignIn) => {
    found.current = signIn;
    // This tab does not know where the person started: the sign-in's own project is the next best place.
    if (!view.placed && signIn.projectId && signIn.projectId !== activeProject) {
      home.current = null;
      void router.navigate({ href: `/p/${encodeURIComponent(signIn.projectId)}/connections`, replace: true });
    }
  };
  return (
    <ChooseCloudflareAccountSheet
      key={view.tokenRef}
      tokenRef={view.tokenRef}
      projectId={projectId}
      onFound={onFound}
      onStop={end}
      onSignInAgain={() => {
        const signIn = found.current;
        const replacing = view.replacing ?? (signIn?.replaceTokenRef ? { tokenRef: signIn.replaceTokenRef, accountName: null } : null);
        end();
        connectCloudflareHere({ projectId: signIn?.projectId ?? projectId, orgId: signIn?.orgId ?? orgId, replacing });
      }}
      onConnected={() => {
        connected.current = true;
        forgetCloudflareSignIn();
      }}
      onClose={end}
      onRepair={openRepair}
    />
  );
}
