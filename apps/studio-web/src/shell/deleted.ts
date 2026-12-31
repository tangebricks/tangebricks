import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { create } from "zustand";
import { fetchAuthMe } from "../api.ts";
import type { Outcome } from "../data/account.ts";
import { forgetPushOf, releasePushOnSignOut } from "../notifications/push-subscribe.ts";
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

/** Browser storage of Studio, whichever module wrote it. */
const PREFIXES = ["studio:", "studio.", "tangebricks:", "px_studio_"];

function removeKeys(storage: Storage | undefined, which: (key: string, value: string) => boolean): void {
  try {
    if (!storage) return;
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((key) => key !== null);
    for (const key of keys) if (PREFIXES.some((prefix) => key.startsWith(prefix)) && which(key, storage.getItem(key) ?? "")) storage.removeItem(key);
  } catch {
    // Storage the browser refuses to read holds nothing of ours.
  }
}

type Deleted = { deleted: "person" | "organization"; id: string };
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("tangebricks-studio-deleted");
/** Node keeps a process alive for an open channel (unit tests). */
(channel as { unref?: () => void } | null)?.unref?.();

async function forgetPersonHere(queryClient: QueryClient): Promise<void> {
  // The rows for push are gone on the server; this ends the browser's own subscription.
  await releasePushOnSignOut();
  wipeClientState(queryClient);
  forgetSessionExpiry();
  for (const storage of [globalThis.sessionStorage, globalThis.localStorage]) removeKeys(storage, () => true);
}

export async function forgetPerson(queryClient: QueryClient, id: string): Promise<void> {
  channel?.postMessage({ deleted: "person", id } satisfies Deleted);
  await forgetPersonHere(queryClient);
}

async function forgetOrganizationHere(queryClient: QueryClient, orgId: string): Promise<void> {
  const state = useStudioStore.getState();
  const projects = state.projects.filter((p) => p.orgId === orgId).map((p) => p.project);
  const names = [orgId, ...projects];
  const others = state.orgs.filter((org) => org.id !== orgId);
  if (state.activeOrgId === orgId) state.applyRoute({ org: others[0]?.id, project: null });
  useStudioStore.setState((now) => ({ orgs: others, projects: now.projects.filter((p) => p.orgId !== orgId) }));
  queryClient.removeQueries({ predicate: ({ queryKey }) => names.some((name) => JSON.stringify(queryKey).includes(JSON.stringify(name))) });
  forgetPlaces();
  await forgetPushOf(orgId);
  for (const storage of [globalThis.sessionStorage, globalThis.localStorage])
    removeKeys(storage, (key, value) =>
      names.some((name) => key.split(/[:.]/).includes(name) || key.endsWith(`_${name}`) || value.includes(JSON.stringify(name))),
    );
  // Somebody whose last organization this was has a personal one now.
  const me = await fetchAuthMe();
  if (me.status === "signed-in" && useStudioStore.getState().user?.id === me.user.id)
    useStudioStore.getState().setAuth(me.user, me.orgs, me.orgs[0]?.id ?? null);
}

export async function forgetOrganization(queryClient: QueryClient, orgId: string): Promise<void> {
  channel?.postMessage({ deleted: "organization", id: orgId } satisfies Deleted);
  await forgetOrganizationHere(queryClient, orgId);
}

/** Hears what another tab deleted; `leave` takes a page of the deleted organization away. Render it once, at the root. */
export function useDeletedElsewhere(queryClient: QueryClient, leave: () => void): void {
  useEffect(() => {
    if (!channel) return;
    const hear = ({ data }: MessageEvent<Deleted>) => {
      const { user, orgs, activeOrgId } = useStudioStore.getState();
      const here = useLeaving.getState().leaving?.id === data.id;
      changeLeaving(data.id, { heard: true });
      if (data.deleted === "person" && user?.id === data.id) void forgetPersonHere(queryClient);
      if (data.deleted === "organization" && orgs.some((org) => org.id === data.id)) {
        if (activeOrgId === data.id && !here) leave();
        void forgetOrganizationHere(queryClient, data.id);
      }
    };
    channel.addEventListener("message", hear);
    return () => channel.removeEventListener("message", hear);
  }, [queryClient, leave]);
}
