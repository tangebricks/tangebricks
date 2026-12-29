import type { PermissionTable } from "@tangebricks/sdk";

/** The permission this brick's routes check, as declared in brick.manifest.json `permissions`. */
export const PRESENCE_PERMISSIONS = {
  brick: "realtime-presence",
  permissions: {
    "rooms.manage": { description: "Send presence for, or remove, another member in a room", defaultRoles: ["owner", "admin"] },
  },
} as const satisfies PermissionTable;
