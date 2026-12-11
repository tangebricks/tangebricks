import type { OrgMembersPayload } from "../../api.ts";
import { SETTINGS_COPY } from "../../copy/settings.ts";
import { absoluteDate } from "../../copy/time.ts";
import type { StudioOrgRole } from "../../types.ts";

// Story 11.16: what the Members table shows, from the members API's answer and who is looking (pure; the page renders
// it). The rules are the API's (story 11.15): only an owner touches an owner or makes one, the last owner keeps their
// role and stays, and only owners and admins manage members. The server checks every one of them again.

export interface MemberRow {
  id: string;
  kind: "member" | "invite";
  /** The member's name, or for an invite the email that was typed. */
  name: string;
  email: string | null;
  role: StudioOrgRole;
  /** When they joined; null for an invite. */
  joinedAt: string | null;
  /** Why Change role is off for this row (null when it is on). */
  changeRoleReason: string | null;
  /** Why Remove (or Cancel invite) is off for this row. */
  removeReason: string | null;
}

const ROLE_ORDER: readonly StudioOrgRole[] = ["owner", "admin", "builder", "viewer"];

export interface Viewer {
  role: StudioOrgRole | null;
  /** Why this person can't manage members (null when they can). */
  manageReason: string | null;
}

/** The table's rows: members (owners first, then by join date as the server sends them), then open invites. */
export function memberRows(payload: OrgMembersPayload, viewer: Viewer): MemberRow[] {
  const owners = payload.members.filter((m) => m.role === "owner").length;
  const byRole = [...payload.members].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role));
  const members = byRole.map((member): MemberRow => {
    const reason = memberReason(member.role, owners, viewer);
    return {
      id: member.userId,
      kind: "member",
      name: member.name?.trim() || member.email || SETTINGS_COPY.members.unnamed,
      email: member.email ?? null,
      role: member.role,
      joinedAt: member.joinedAt,
      changeRoleReason: reason,
      removeReason: reason,
    };
  });
  const invites = (payload.invites ?? []).map((invite): MemberRow => {
    const reason = viewer.manageReason ?? (invite.role === "owner" && viewer.role !== "owner" ? SETTINGS_COPY.reasons.ownerInviteOnly : null);
    return {
      id: invite.id,
      kind: "invite",
      name: invite.email,
      email: invite.email,
      role: invite.role,
      joinedAt: null,
      changeRoleReason: reason,
      removeReason: reason,
    };
  });
  return [...members, ...invites];
}

function memberReason(role: StudioOrgRole, owners: number, viewer: Viewer): string | null {
  if (viewer.manageReason) return viewer.manageReason;
  if (role === "owner" && viewer.role !== "owner") return SETTINGS_COPY.reasons.ownerOnly;
  if (role === "owner" && owners <= 1) return SETTINGS_COPY.reasons.lastOwner;
  return null;
}

/** The roles someone may give: an owner any, an admin any but owner (offered, off, with the reason). */
export function roleChoices(viewerRole: StudioOrgRole | null): Array<{ role: StudioOrgRole; disabledReason: string | null }> {
  return ROLE_ORDER.map((role) => ({ role, disabledReason: role === "owner" && viewerRole !== "owner" ? SETTINGS_COPY.reasons.ownerRoleOnly : null }));
}

/** The role an invite starts at: builder, the usual one. */
export const DEFAULT_INVITE_ROLE: StudioOrgRole = "builder";

/** Why the invite can't be sent yet (null when it can). */
export function inviteEmailReason(email: string): string | null {
  const trimmed = email.trim();
  if (trimmed === "") return SETTINGS_COPY.reasons.noEmail;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return SETTINGS_COPY.reasons.badEmail;
  return null;
}

/** "9 Dec 2026" (copy/time.ts); empty for a date that doesn't parse. */
export function joinedDate(iso: string): string {
  return absoluteDate(iso) ?? "";
}
