// Story 11.16: the Members table's rows and their reasons, from the members API's answer and who is looking.
import { describe, expect, it } from "vitest";
import type { OrgMembersPayload } from "../src/api.ts";
import { SETTINGS_COPY } from "../src/copy/settings.ts";
import { inviteEmailReason, memberRows, roleChoices } from "../src/pages/settings/members-face.ts";

const at = "2026-12-01T10:00:00.000Z";
const payload = (owners = 1): OrgMembersPayload => ({
  members: [
    { userId: "u_b", name: "Bo", email: "bo@example.com", role: "builder", joinedAt: at },
    ...Array.from({ length: owners }, (_, i) => ({ userId: `u_o${i}`, name: `Owner ${i}`, email: `o${i}@example.com`, role: "owner" as const, joinedAt: at })),
    { userId: "u_a", name: null, email: "ada@example.com", role: "admin", joinedAt: at },
  ],
  invites: [
    { id: "inv_1", email: "new@example.com", role: "viewer", invitedBy: { userId: "u_o0", name: "Owner 0" }, createdAt: at, expiresAt: at },
    { id: "inv_2", email: "boss@example.com", role: "owner", invitedBy: { userId: "u_o0", name: "Owner 0" }, createdAt: at, expiresAt: at },
  ],
});

describe("members face", () => {
  it("lists owners first, then invites as the email typed; a member with no name shows their email", () => {
    const rows = memberRows(payload(), { role: "owner", manageReason: null });
    expect(rows.map((r) => [r.kind, r.name, r.role])).toEqual([
      ["member", "Owner 0", "owner"],
      ["member", "ada@example.com", "admin"],
      ["member", "Bo", "builder"],
      ["invite", "new@example.com", "viewer"],
      ["invite", "boss@example.com", "owner"],
    ]);
  });

  it("keeps the last owner's role and stays; with two owners an owner may change either", () => {
    const one = memberRows(payload(1), { role: "owner", manageReason: null });
    expect(one[0]).toMatchObject({ changeRoleReason: SETTINGS_COPY.reasons.lastOwner, removeReason: SETTINGS_COPY.reasons.lastOwner });
    const two = memberRows(payload(2), { role: "owner", manageReason: null });
    expect(two.filter((r) => r.role === "owner").every((r) => r.changeRoleReason === null && r.removeReason === null)).toBe(true);
  });

  it("an admin never touches an owner or an owner's invite, and manages the rest", () => {
    const rows = memberRows(payload(2), { role: "admin", manageReason: null });
    expect(rows.filter((r) => r.role === "owner").map((r) => r.removeReason)).toEqual([
      SETTINGS_COPY.reasons.ownerOnly,
      SETTINGS_COPY.reasons.ownerOnly,
      SETTINGS_COPY.reasons.ownerInviteOnly,
    ]);
    expect(rows.find((r) => r.id === "u_b")?.changeRoleReason).toBeNull();
    expect(rows.find((r) => r.id === "inv_1")?.removeReason).toBeNull();
    expect(roleChoices("admin").find((c) => c.role === "owner")?.disabledReason).toBe(SETTINGS_COPY.reasons.ownerRoleOnly);
    expect(roleChoices("owner").every((c) => c.disabledReason === null)).toBe(true);
  });

  it("a builder gets the reason on every row", () => {
    const reason = "Builders can't manage members. Ask an owner or admin.";
    const rows = memberRows({ members: payload().members }, { role: "builder", manageReason: reason });
    expect(rows.every((r) => r.changeRoleReason === reason && r.removeReason === reason)).toBe(true);
  });

  it("asks for an email that looks like one", () => {
    expect(inviteEmailReason("  ")).toBe(SETTINGS_COPY.reasons.noEmail);
    expect(inviteEmailReason("bo@")).toBe(SETTINGS_COPY.reasons.badEmail);
    expect(inviteEmailReason(" bo@example.com ")).toBeNull();
  });
});
