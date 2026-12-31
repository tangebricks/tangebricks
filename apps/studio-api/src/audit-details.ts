// Story 16.9: what a log entry's details say to somebody who does not manage the organization. The members page shows invited
// addresses to owners and admins only, and the activity log follows it.
import { canManageOrg, type StudioCaller, type StudioOrgRole } from "./auth.ts";

/** Fields that hold an address, a hint of a key, or the name of a Cloudflare account, which is often its owner's address. */
const FOR_MANAGERS = /e-?mail(?!_?verified)|account_?name|hint|last_?4|network|ip_?(address|hash)|^ip$/i;
/** An address anywhere in a text. With a dot and letters at its end, so `hono@4.1.2` is none. */
const ADDRESS = /[^\s@"<>(),;:\\/[\]{}]+@[^\s@"<>(),;:\\/[\]{}]*\.(?:xn--[a-z0-9-]+|\p{L}{2,})(?:'s)?/giu;

/** An agent never sees them: the members page takes no agent token either. */
export const seesPrivateDetails = (caller: StudioCaller, role: StudioOrgRole | null): boolean => caller.kind === "session" && canManageOrg(role);

/** `value` without those fields, and without addresses in the rest. */
export function withoutPrivateDetails<T>(value: T): T {
  const clean = (part: unknown): unknown => {
    if (typeof part === "string") return part.includes("@") ? part.replace(ADDRESS, "(email address)") : part;
    if (Array.isArray(part)) return part.map(clean);
    if (part === null || typeof part !== "object") return part;
    return Object.fromEntries(
      Object.entries(part)
        .filter(([key]) => !FOR_MANAGERS.test(key))
        .map(([key, entry]) => [clean(key), clean(entry)]),
    );
  };
  return clean(value) as T;
}
