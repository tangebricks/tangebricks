import type { PermissionTable } from "@tangebricks/sdk";

/**
 * Story 3.4: the permissions this brick's routes check, as declared in brick.manifest.json `permissions` (the
 * route-permission gate keeps the two equal). The default roles are what the routes allowed before. The role-rank rules
 * still apply on top (no invite above your own role, no removing or re-roling a member at or above your own rank), so a
 * custom grant never lets a caller act above their own workspace role.
 */
export const WORKSPACE_PERMISSIONS = {
  brick: "multi-workspace",
  permissions: {
    "workspace.delete": { description: "Delete the workspace and all its data", defaultRoles: ["owner"] },
    "workspace.rename": { description: "Rename the workspace", defaultRoles: ["owner", "admin"] },
    "workspace.set_two_factor": { description: "Require two-factor sign-in of the members", defaultRoles: ["owner"] },
    "invites.create": { description: "Invite someone to the workspace", defaultRoles: ["owner", "admin"] },
    "invites.revoke": { description: "Revoke a pending invite", defaultRoles: ["owner", "admin"] },
    "members.remove": { description: "Remove another member from the workspace", defaultRoles: ["owner", "admin"] },
    "members.set_role": { description: "Change the role of a member", defaultRoles: ["owner", "admin"], delegable: false },
  },
} as const satisfies PermissionTable;
