import { fetchAuthMe, fetchStudioOrgs, fetchStudioProjects } from "./api.ts";
import { useStudioStore } from "./store.ts";
import type { StudioOrg, StudioUser } from "./types.ts";

/** Whether Studio has nothing to show this person: an operator suspended them, or every organization they are in. */
export const nothingLeft = (user: StudioUser | null, orgs: readonly StudioOrg[]): boolean =>
  Boolean(user?.suspended) || (orgs.length === 0 && Boolean(user?.suspendedOrgs?.length));

// The session check (story 7.8; story 7.14 review). It asks the server who is signed in and loads their orgs and
// projects into the store. Only a 401 or 403 from /api/auth/me means signed out. Any other failure (offline, a 5xx,
// the orgs or projects not loading) leaves Studio "unreachable": it shows "Studio couldn't reach the server" with
// Retry, and it never sends the visitor to sign in for it.

/**
 * Runs the session check once. Either way it sets `authChecked`; `authUnreachable` says whether it got an answer.
 * `isCancelled` drops the answer of a check whose caller has gone.
 */
export async function checkSession(isCancelled: () => boolean = () => false): Promise<void> {
  const store = useStudioStore.getState;
  /** Someone signed in meanwhile (the sign-in form): that answer wins. */
  const settled = () => {
    if (isCancelled()) return true;
    if (!store().user) return false;
    store().setAuthUnreachable(false);
    store().setAuthChecked(true);
    return true;
  };
  const unreachable = () => {
    if (settled()) return;
    store().setAuthUnreachable(true);
    store().setAuthChecked(true);
  };
  const me = await fetchAuthMe();
  if (settled()) return;
  if (me.status === "unreachable") return unreachable();
  if (me.status === "signed-out") {
    store().setAuthUnreachable(false);
    store().setAuthChecked(true);
    return;
  }
  if (nothingLeft(me.user, me.orgs)) {
    // Every other request would be refused: the page about it is all there is to show.
    store().setAuth(me.user, [], null);
    store().setAuthUnreachable(false);
    store().setAuthChecked(true);
    return;
  }
  let orgs = me.orgs;
  let projects;
  try {
    if (orgs.length === 0) orgs = await fetchStudioOrgs();
    projects = await fetchStudioProjects();
  } catch {
    return unreachable();
  }
  if (settled()) return;
  store().setAuth(me.user, orgs, orgs[0]?.id ?? null);
  // Keeps the project a route already opened; otherwise the first one.
  store().setProjects(projects);
  store().setAuthUnreachable(false);
  store().setAuthChecked(true);
}
