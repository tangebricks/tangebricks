import type { PermissionTable } from "@tangebricks/sdk";

/**
 * Story 14.46: the permissions this brick's routes check, as declared in brick.manifest.json `permissions` (the
 * route-permission gate keeps the two equal). Every member may start a payment, so an app where each member pays works
 * without a grant; what was paid is for owners and admins, and the person who started a session reads that one.
 */
export const CHECKOUT_PERMISSIONS = {
  brick: "checkout-gateway",
  permissions: {
    "sessions.create": { description: "Start a payment", defaultRoles: ["owner", "admin", "member"] },
    "sessions.read": { description: "Read every checkout session of the workspace", defaultRoles: ["owner", "admin"] },
    "invoices.read": { description: "Read the workspace's invoices", defaultRoles: ["owner", "admin"] },
  },
} as const satisfies PermissionTable;
