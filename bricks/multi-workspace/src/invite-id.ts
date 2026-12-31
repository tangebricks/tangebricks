/** The fields of an invite its `id` is made from: only what the invite list shows to everyone who may read it. */
interface InviteFacts {
  workspace_id: string;
  role: string;
  email: string | null;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
}

const ID_PREFIX = "invite_";

/** Whether a path segment has the form of an invite id (a token never has it: those this brick makes start with `inv_`). */
export const looksLikeInviteId = (value: string): boolean => value.startsWith(ID_PREFIX);

/**
 * Story 14.46: names an invite in the list without its token, so one whose token the caller does not see can still be
 * revoked. It is made from the fields the list shows and never from the token, so it says nothing about the token, and it
 * needs no column, so an app that keeps its invites behind an SQL view has it too. Two open invites that are alike in every
 * one of these fields (made by one person in the same second) have the same id: a revoke then takes one of them.
 */
export async function inviteId(invite: InviteFacts): Promise<string> {
  const facts = [invite.workspace_id, invite.role, invite.email ?? null, invite.created_by ?? null, invite.created_at, invite.expires_at ?? null];
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(facts))));
  return ID_PREFIX + [...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
