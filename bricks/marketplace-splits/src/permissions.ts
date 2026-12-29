import type { PermissionTable } from "@tangebricks/sdk";

/** The permissions this brick's routes check, as declared in brick.manifest.json `permissions`. */
export const MARKETPLACE_PERMISSIONS = {
  brick: "marketplace-splits",
  permissions: {
    "contracts.manage": { description: "Set a vendor's fee, escrow and payout terms", defaultRoles: ["owner", "admin"] },
    "splits.record": { description: "Record a payment split for a vendor", defaultRoles: ["owner", "admin"] },
    "payouts.request": { description: "Pay out a vendor's available balance", defaultRoles: ["owner", "admin"] },
  },
} as const satisfies PermissionTable;
