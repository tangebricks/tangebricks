import { Outlet, useLocation, useRouter, useRouterState } from "@tanstack/react-router";
import type { ParsedLocation } from "@tanstack/react-router";
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { StudioPageView, StudioShell } from "../../components/StudioShell.tsx";
import { canonicalPath, sameSearch } from "../../navigation.ts";
import { PhoneFrame } from "../../phone/frame.tsx";
import type { PhoneFrameProps } from "../../phone/frame.tsx";
import { useInviteAnswer } from "../../shell/invite-answer.tsx";
import { useFrameMode } from "../../phone/use-phone.ts";
import { PhoneViewProvider } from "../../phone/view-switch.tsx";
import { isSigningOut } from "../../shell/sign-out.ts";
import type { StudioRoute, StudioSearch } from "../../navigation.ts";
import { useStudioStore } from "../../store.ts";
import type { StudioNavTab, StudioSelection } from "../../types.ts";
import { NotFoundPage } from "../not-found/index.tsx";
import { SessionUnreachable } from "./session-unreachable.tsx";

// Story 7.8 (AD-1, AD-2): the routed frame around today's pages. A layout route checks the session and the project (or
// org), then renders the legacy shell; a page route mirrors its params and search into the store and renders its page
// in the shell's main area. The store navigates back through the bridge in navigation.ts.

/**
 * True when the browser's URL is still the one this render is for. The store can ask for a newer URL (each keystroke
 * in a filter does) before the router has rendered the last one; mirroring the older URL then would undo the newer.
 */
function useIsCurrentLocation(): (location: ParsedLocation) => boolean {
  const router = useRouter();
  return (location) => {
    const current = router.history.location;
    if (canonicalPath(current.pathname) !== canonicalPath(location.pathname)) return false;
    const params = Object.fromEntries(new URLSearchParams(current.search));
    return sameSearch(params, location.search as Record<string, unknown>);
  };
}

/**
 * The location the rendered matches belong to. The router's `location` moves to a new URL before that URL's matches
 * (and so the params and search a route reads) render; `resolvedLocation` moves only once they have.
 */
function useRenderedLocation(): ParsedLocation {
  return useRouterState({ select: (s) => s.resolvedLocation ?? s.location });
}

/**
 * Signed out: the sign-in page, which brings the visitor back to this URL. Not yet known: nothing. Just signed out
 * from the account menu (story 7.14): the sign-in page with no URL to come back to. The session check got no answer
 * (offline, a 5xx): "Studio couldn't reach the server" with Retry, and no sign-in (story 7.14 review).
 * `stay`: the page says what happened to an account that is deleted, so it needs no user any more (story 16.8).
 */
export function RequireUser({ children, stay = false }: { children: ReactNode; stay?: boolean }) {
  const user = useStudioStore((s) => s.user);
  const authChecked = useStudioStore((s) => s.authChecked);
  const unreachable = useStudioStore((s) => s.authUnreachable);
  const router = useRouter();
  const href = useLocation({ select: (l) => l.href });
  // The URL to come back to is the one this page opened on; once the sign-in navigation starts, the router's
  // location is already the sign-in page's, so it is read once.
  const sentRef = useRef(false);
  const signedOut = !user && authChecked && !unreachable;
  useLayoutEffect(() => {
    if (!signedOut || stay) {
      sentRef.current = false;
      return;
    }
    if (sentRef.current) return;
    sentRef.current = true;
    void router.navigate({ to: "/sign-in", search: isSigningOut() ? {} : { redirect: href }, replace: true });
  }, [signedOut, stay, href, router]);
  if (user || stay) return <>{children}</>;
  return unreachable && authChecked ? <SessionUnreachable /> : null;
}

/**
 * Mirrors a layout route's project or org into the store before anything under it renders, so the shell loads the
 * project the URL names and no other. Returns true once it has: from then on the frame stays up, even while the store
 * already shows the next URL the router has yet to render (a project picked in the shell).
 */
function useLayoutRoute(route: StudioRoute, inStore: boolean): boolean {
  const location = useRenderedLocation();
  const isCurrent = useIsCurrentLocation();
  const routeRef = useRef(route);
  routeRef.current = route;
  const key = JSON.stringify(route);
  const [appliedKey, setAppliedKey] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (appliedKey === key && (inStore || !isCurrent(location))) return;
    if (appliedKey !== null && !isCurrent(location)) return;
    if (!inStore) useStudioStore.getState().applyRoute(routeRef.current);
    setAppliedKey(key);
    // `appliedKey` is this effect's own output.
  }, [key, inStore, location.href]);
  return appliedKey === key;
}

/**
 * Story 12.15: the phone frame with the person's open invites. Answering one is the shell's dialog (11.16), rendered
 * here beside the frame, so the phone's own modules never import a dialog (the dependency-cruiser rule
 * studio-web-phone-no-editing-surface): joining an org changes the person's memberships, not the project.
 */
function PhoneFrameWithInvites(props: Omit<PhoneFrameProps, "invites">) {
  const answer = useInviteAnswer();
  return (
    <>
      <PhoneFrame {...(props as PhoneFrameProps)} invites={{ list: answer.invites, onOpen: answer.open }} />
      {answer.dialog}
    </>
  );
}

/** `/p/$project`: the legacy shell for a project the signed-in user has; "Project not found" for any other. */
export function ProjectFrame({ project }: { project: string }) {
  const known = useStudioStore((s) => s.projects.find((p) => p.project === project));
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const route: StudioRoute = { project, org: known?.orgId };
  const ready = useLayoutRoute(route, !known || (activeProjectId === project && activeOrgId === known.orgId));
  const mode = useFrameMode();
  if (!known) return <NotFoundPage kind="project" name={project} />;
  if (!ready) return null;
  // Story 12.1 (AD-12): below 1024px, the phone frame over the same routes; it never renders the desktop page. The
  // frame is chosen at load and on navigation only, never mid-page (review of #230, H1).
  if (mode.phone) return <PhoneFrameWithInvites project={project} onChooseDesktop={mode.chooseDesktopView} />;
  return (
    <PhoneViewProvider onChoose={() => mode.choosePhoneView(`/p/${encodeURIComponent(project)}/overview`)}>
      <StudioShell>
        <Outlet />
      </StudioShell>
    </PhoneViewProvider>
  );
}

/** `/o/$org`: the legacy shell for an org the signed-in user belongs to, on one of its projects (if it has any). */
export function OrgFrame({ org }: { org: string }) {
  const orgName = useStudioStore((s) => s.orgs.find((o) => o.id === org)?.name);
  const known = orgName !== undefined;
  const projects = useStudioStore((s) => s.projects);
  const activeOrgId = useStudioStore((s) => s.activeOrgId);
  const activeProjectId = useStudioStore((s) => s.activeProjectId);
  const orgProjects = projects.filter((p) => p.orgId === org);
  const project = orgProjects.some((p) => p.project === activeProjectId) ? activeProjectId : (orgProjects[0]?.project ?? null);
  const ready = useLayoutRoute({ org, project }, !known || (activeOrgId === org && activeProjectId === project));
  const mode = useFrameMode();
  if (!known) return <NotFoundPage kind="org" name={org} />;
  if (!ready) return null;
  // Story 12.1: on the phone the org's pages say "Open on desktop", under the org's name (no project, no tab bar).
  if (mode.phone) return <PhoneFrameWithInvites org={{ id: org, name: orgName ?? org }} onChooseDesktop={mode.chooseDesktopView} />;
  return (
    <PhoneViewProvider onChoose={() => mode.choosePhoneView()}>
      <StudioShell>
        <Outlet />
      </StudioShell>
    </PhoneViewProvider>
  );
}

export interface StudioRoutePageProps {
  nav: StudioNavTab;
  project?: string;
  org?: string;
  selection: StudioSelection | null;
  /** The route's validated search (invalid values already back at their defaults, unknown params dropped). */
  search: StudioSearch;
  /** The Inbox's selected item, from its path (story 8.1). */
  item?: string;
  /** A new page (src/pages/<page>) to render in place of the legacy page view, once the store shows the route. */
  children?: ReactNode;
}

/**
 * A page route: mirrors the route into the store, and renders the page once the store shows it, so the page never
 * mounts on another page's state. A search with an invalid or unknown param never gets here: the route's `beforeLoad`
 * (`correctSearch` in navigation.ts) has already replaced the URL with the corrected one.
 */
export function StudioRoutePage({ nav, project, org, selection, search, item, children }: StudioRoutePageProps) {
  const location = useRenderedLocation();
  const isCurrent = useIsCurrentLocation();
  const route: StudioRoute = { nav, project, org, selection, search, ...(item !== undefined ? { item } : {}) };
  const routeRef = useRef(route);
  routeRef.current = route;
  const locationRef = useRef(location);
  locationRef.current = location;
  const key = JSON.stringify(route);
  const [applied, setApplied] = useState(false);

  useLayoutEffect(() => {
    const stale = !isCurrent(locationRef.current);
    if (stale && applied) return;
    useStudioStore.getState().applyRoute(routeRef.current);
    setApplied(true);
    // `key` stands for the route; `applied` is read only to skip a stale URL after the first mirror.
  }, [key, location.href]);

  if (!applied) return null;
  return children !== undefined ? <>{children}</> : <StudioPageView nav={nav} />;
}
