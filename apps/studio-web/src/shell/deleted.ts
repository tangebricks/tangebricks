import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { create } from "zustand";
import { fetchAuthMe } from "../api.ts";
import type { Outcome } from "../data/account.ts";
import { forgetPushOf, releasePushOnSignOut } from "../notifications/push-subscribe.ts";
import { forgetStartEmpty } from "../pages/_shared/overview-state.ts";
import { useStudioStore } from "../store.ts";
import { forgetSessionExpiry } from "./session-expiry.ts";
import { forgetPlaces } from "./sidebar-memory.ts";
import { wipeClientState } from "./sign-out.ts";

// Story 16.8: what this browser still has of a deleted person or organization goes, in every open tab. The tab that deleted it
// tells the others over a BroadcastChannel; each cleans its own memory and sessionStorage. A tab in a browser without that
// channel notices with its next request, which the server refuses.

/**
 * A deletion that runs or has ended, and is still on the page: the page about it stays although nobody is signed in any more,
 * or the organization is gone. `id` is the person's or the organization's.
 */
export interface Leaving {
  id: string;
  name: string;
  step: "sending" | "checking" | "over";
  outcome: Outcome | null;
  /** Another tab said that it is deleted. */
  heard?: boolean;
}
export const useLeaving = create<{ leaving: Leaving | null }>(() => ({ leaving: null }));
export const setLeaving = (leaving: Leaving | null) => useLeaving.setState({ leaving });
export const changeLeaving = (id: string, change: Partial<Leaving>) =>
  useLeaving.setState(({ leaving }) => ({ leaving: leaving?.id === id ? { ...leaving, ...change } : leaving }));

/** Whether a page about it must stay without a session: while it runs, and when it went through. */
export const staysWithoutUser = (leaving: Leaving | null) =>
  leaving !== null && (leaving.step !== "over" || ["deleted", "signed-out", "session-ended", "not-theirs"].includes(leaving.outcome?.kind ?? ""));

/** Browser storage of Studio, whichever module wrote it. */
const PREFIXES = ["studio:", "studio.", "tangebricks:", "px_studio_"];

function removeKeys(which: (key: string) => boolean): void {
  for (const storage of [globalThis.sessionStorage, globalThis.localStorage]) {
    try {
      const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((key) => key !== null);
      for (const key of keys) if (which(key)) storage.removeItem(key);
    } catch {
      // Storage the browser refuses to read holds nothing of ours.
    }
  }
}

type Deleted = { deleted: "person" | "organization"; id: string };
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("tangebricks-studio-deleted");
/** Node keeps a process alive for an open channel (unit tests). */
(channel as { unref?: () => void } | null)?.unref?.();

async function forgetPersonHere(queryClient: QueryClient): Promise<void> {
  wipeClientState(queryClient);
  forgetSessionExpiry();
  // The rows for push are gone on the server; without a user this only ends the browser's own subscription.
  await releasePushOnSignOut();
  removeKeys((key) => PREFIXES.some((prefix) => key.startsWith(prefix)));
}

export async function forgetPerson(queryClient: QueryClient, id: string): Promise<void> {
  channel?.postMessage({ deleted: "person", id } satisfies Deleted);
  await forgetPersonHere(queryClient);
}

async function forgetOrganizationHere(queryClient: QueryClient, orgId: string): Promise<void> {
  const state = useStudioStore.getState();
  const projects = state.projects.filter((p) => p.orgId === orgId).map((p) => p.project);
  const others = state.orgs.filter((org) => org.id !== orgId);
  const active = state.activeOrgId === orgId ? others[0]?.id : state.activeOrgId;
  if (state.activeOrgId === orgId) state.applyRoute({ org: others[0]?.id, project: null });
  useStudioStore.setState((now) => ({ orgs: others, projects: now.projects.filter((p) => p.orgId !== orgId) }));
  queryClient.removeQueries({
    predicate: ({ queryKey }) => JSON.stringify(queryKey).includes(JSON.stringify(orgId)) || (queryKey[0] === "p" && projects.includes(String(queryKey[1]))),
  });
  forgetPlaces();
  await forgetPushOf(orgId);
  // The review's chosen changes, the data browser's place, and a sign-in with Cloudflare that is under way.
  removeKeys(
    (key) =>
      key === "studio:cloudflareSignIn" ||
      projects.some((project) => key.startsWith(`studio:proposalOps:${project}:`) || key === `px_studio_data_browser_${project}`),
  );
  for (const project of projects) forgetStartEmpty(project);
  // Somebody whose last organization this was has a personal one now.
  const me = await fetchAuthMe();
  if (me.status === "signed-in" && useStudioStore.getState().user?.id === me.user.id)
    useStudioStore.getState().setAuth(me.user, me.orgs, me.orgs.find((org) => org.id === active)?.id ?? me.orgs[0]?.id ?? null);
}

export async function forgetOrganization(queryClient: QueryClient, orgId: string): Promise<void> {
  channel?.postMessage({ deleted: "organization", id: orgId } satisfies Deleted);
  await forgetOrganizationHere(queryClient, orgId);
}

/** Hears what another tab deleted; `leave` takes this tab away from it when it shows a page of the deleted organization. Render it once, at the root. */
export function useDeletedElsewhere(queryClient: QueryClient, leave: (orgId: string, projects: string[]) => void): void {
  useEffect(() => {
    if (!channel) return;
    const hear = ({ data }: MessageEvent<Deleted>) => {
      const { user, orgs, projects } = useStudioStore.getState();
      const here = useLeaving.getState().leaving?.id === data.id;
      changeLeaving(data.id, { heard: true });
      // An attempt that ended here before, without success, is no longer what is true. One that runs ends by itself.
      if (useLeaving.getState().leaving?.step === "over" && useLeaving.getState().leaving?.outcome?.kind !== "deleted")
        changeLeaving(data.id, { outcome: { kind: data.deleted === "person" ? "signed-out" : "not-theirs" } });
      if (data.deleted === "person" && user?.id === data.id) void forgetPersonHere(queryClient);
      if (data.deleted === "organization" && orgs.some((org) => org.id === data.id)) {
        if (!here)
          leave(
            data.id,
            projects.filter((p) => p.orgId === data.id).map((p) => p.project),
          );
        void forgetOrganizationHere(queryClient, data.id);
      }
    };
    channel.addEventListener("message", hear);
    return () => channel.removeEventListener("message", hear);
  }, [queryClient, leave]);
}
