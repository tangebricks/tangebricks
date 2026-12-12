import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  StudioApiError,
  answerMyInvite,
  cancelOrgInvite,
  changeOrgMemberRole,
  fetchMyInvites,
  fetchOrgMembers,
  fetchStudioOrgs,
  fetchStudioProjects,
  inviteOrgMember,
  removeOrgMember,
} from "../api.ts";
import { useStudioStore } from "../store.ts";
import type { StudioOrgRole } from "../types.ts";

// Story 11.16 (AD-7; EXPERIENCE.md Settings): the org's members and open invites as server state,
// `GET /api/orgs/:orgId/members`, under `['o', orgId, 'members']`. Any member may list them (owners and admins also get
// emails and invites). Every change (invite, role, remove, cancel invite) loads the list again, so the table shows what
// the server holds. The signed-in person's own invites are `['me', 'invites']`; accepting one reloads their orgs and
// projects and opens the org they joined.

export function membersKey(orgId: string) {
  return ["o", orgId, "members"] as const;
}

const MY_INVITES_KEY = ["me", "invites"] as const;

/** A failure without a code (the request never reached Studio) becomes REQUEST_FAILED, so copy words it (AD-10). */
function coded(error: unknown, fallback: string): StudioApiError {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

async function attempt<T>(run: () => Promise<T>, fallback: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw coded(error, fallback);
  }
}

/** The members list's query function (also used by data/people.ts under the same key, story 12.15). */
export function loadMembers(orgId: string) {
  return attempt(() => fetchOrgMembers(orgId), "Failed to load members");
}

export function useMembers(orgId: string | null) {
  return useQuery({
    queryKey: membersKey(orgId ?? ""),
    queryFn: () => loadMembers(orgId ?? ""),
    enabled: Boolean(orgId),
    retry: false,
    refetchOnWindowFocus: false,
  });
}

type MemberChange =
  | { kind: "invite"; email: string; role: StudioOrgRole }
  | { kind: "role"; userId: string; role: StudioOrgRole }
  | { kind: "remove"; userId: string }
  | { kind: "cancel-invite"; inviteId: string };

/** One mutation for every change to the members list; it answers whether an add became an invite. */
export function useChangeMembers(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (change: MemberChange): Promise<{ kind: "invited" | "member" } | null> =>
      attempt(async () => {
        const org = orgId ?? "";
        switch (change.kind) {
          case "invite":
            return inviteOrgMember(org, change.email, change.role);
          case "role":
            await changeOrgMemberRole(org, change.userId, change.role);
            return null;
          case "remove":
            await removeOrgMember(org, change.userId);
            return null;
          case "cancel-invite":
            await cancelOrgInvite(org, change.inviteId);
            return null;
        }
      }, "Failed to change the members"),
    onSettled: () => void client.invalidateQueries({ queryKey: membersKey(orgId ?? "") }),
  });
}

/** The signed-in person's open invites. */
export function useMyInvites(enabled: boolean) {
  return useQuery({
    queryKey: MY_INVITES_KEY,
    queryFn: () => attempt(fetchMyInvites, "Failed to load invites"),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/**
 * Accepts or declines an invite. An accepted one reloads the orgs and projects; `joinOrg` then opens the org joined (the
 * caller runs it after saying so, since opening another org remounts the shell).
 */
export function useAnswerInvite() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ inviteId, orgId, role, answer }: { inviteId: string; orgId: string; role: StudioOrgRole; answer: "accept" | "decline" }) =>
      attempt(async () => {
        await answerMyInvite(inviteId, answer, role);
        if (answer === "decline") return null;
        const [orgs, projects] = await Promise.all([fetchStudioOrgs(), fetchStudioProjects()]);
        return () => {
          const store = useStudioStore.getState();
          store.setAuth(store.user, orgs, orgId);
          store.setProjects(projects);
          store.selectOrg(orgId);
        };
      }, "Failed to answer the invite"),
    onSettled: () => void client.invalidateQueries({ queryKey: MY_INVITES_KEY }),
  });
}
