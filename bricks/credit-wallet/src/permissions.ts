import type { PermissionTable } from "@tangebricks/sdk";

/**
 * Story 14.47: the permissions this brick's routes check, as declared in brick.manifest.json `permissions` (the
 * route-permission gate keeps the two equal). Every member spends the workspace's credits and tops them up, on purpose. The
 * whole history is for owners and admins; without `ledger.read` a person reads their own entries. The balance and the list
 * of prices need no permission: every member sees them.
 */
export const WALLET_PERMISSIONS = {
  brick: "credit-wallet",
  permissions: {
    "ledger.read": { description: "Read the workspace's whole credit history", defaultRoles: ["owner", "admin"] },
    "credits.spend": { description: "Spend the workspace's credits", defaultRoles: ["owner", "admin", "member"] },
    "credits.transfer": { description: "Move credits to another workspace", defaultRoles: ["owner", "admin"] },
    "costs.manage": { description: "Set what an action costs", defaultRoles: ["owner", "admin"] },
    "topups.create": { description: "Start a payment that adds credits", defaultRoles: ["owner", "admin", "member"] },
  },
} as const satisfies PermissionTable;
